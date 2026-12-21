"""
Init DB - create tables, migrate columns, and bootstrap default admin.

项目未用 Alembic：新列通过幂等的 ALTER TABLE ... ADD COLUMN IF NOT EXISTS 补齐，
说明见 progress.txt（US-004）。
"""
import logging
import secrets

from sqlalchemy import Sequence, func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.tokens import extract_salt, hash_password
from app.db.session import AsyncSessionLocal, engine
from app.db.models import Base, User
from app.users.profile import LOCAL_NAMES

logger = logging.getLogger("mincal.db")
EVENT_VERSIONS = Sequence("event_version_seq")

# US-004：users 表补列（幂等，可重复执行）
_USER_MIGRATIONS = (
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS salt VARCHAR(64)",
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE",
    # username 数据库级唯一约束的兜底（create_all 建的新表已含 UNIQUE）
    "CREATE UNIQUE INDEX IF NOT EXISTS users_username_unq ON users (username)",
)

# US-008：refresh_tokens / auth_audit_logs 建表与唯一约束（幂等，可重复执行）
_AUTH_MIGRATIONS = (
    """CREATE TABLE IF NOT EXISTS refresh_tokens (
        id UUID PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash VARCHAR(64) NOT NULL,
        family_id UUID NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ
    )""",
    "CREATE UNIQUE INDEX IF NOT EXISTS refresh_tokens_token_hash_unq ON refresh_tokens (token_hash)",
    "CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON refresh_tokens (family_id)",
    "CREATE INDEX IF NOT EXISTS refresh_tokens_user_idx ON refresh_tokens (user_id)",
    """CREATE TABLE IF NOT EXISTS auth_audit_logs (
        id UUID PRIMARY KEY,
        "timestamp" TIMESTAMPTZ NOT NULL DEFAULT now(),
        event_type VARCHAR(32) NOT NULL,
        username VARCHAR(64) NOT NULL,
        ip VARCHAR(64) NOT NULL,
        detail TEXT
    )""",
    'CREATE INDEX IF NOT EXISTS auth_audit_logs_timestamp_idx ON auth_audit_logs ("timestamp")',
    "CREATE INDEX IF NOT EXISTS auth_audit_logs_username_idx ON auth_audit_logs (username)",
)


def generate_default_password() -> str:
    """生成满足 A04 密码策略（≥12 位、含大小写字母与数字）的初始密码。"""
    return "Min1cal-" + secrets.token_hex(6)


async def ensure_default_admin(db) -> User | None:
    """首次启动若无用户，自动创建 admin（演示账号迁移路径）。

    初始密码由密码策略生成，仅在启动日志中提示一次，登录后应立即修改。
    db 参数显式传入，便于测试注入替身 session。
    """
    count = (await db.execute(select(func.count()).select_from(User))).scalar()
    if count:
        return None
    password = generate_default_password()
    hashed = hash_password(password)
    user = User(
        username="admin",
        password_hash=hashed,
        salt=extract_salt(hashed),
        display_name="管理员",
        is_active=True,
        token_version=1,
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)
    logger.warning(
        "已创建默认管理员 admin，初始密码：%s —— 请登录后立即修改！", password
    )
    return user


async def repair_local_names(conn):
    """Update only legacy placeholders. Existing events keep their edit versions."""
    whitespace = " \t\n\r\v\f\u00a0\u3000"
    name = func.btrim(func.coalesce(User.display_name, ""), whitespace)
    username = func.btrim(User.username, whitespace)
    await conn.execute(
        update(User)
        .where(name.in_(LOCAL_NAMES), username != "", User.display_name.is_distinct_from(username))
        .values(display_name=username)
    )


async def init_db():
    """Create tables if not exist, then apply column migrations and seed admin."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        for stmt in _USER_MIGRATIONS + _AUTH_MIGRATIONS:
            await conn.execute(text(stmt))
        await repair_local_names(conn)
        await conn.execute(text(
            "CREATE SEQUENCE IF NOT EXISTS event_version_seq START 1 INCREMENT 1 NO MAXVALUE"
        ))
    async with AsyncSessionLocal() as session:
        await ensure_default_admin(session)


async def lock_event_writes(db: AsyncSession) -> None:
    """Serialize event writers before reading a base version, through commit.

    One lock per REST write or push batch, outside the per-change savepoints.
    Normal SELECTs can still read the last committed snapshot. Taking only a
    row lock wouldn't order sequence allocation across different events.
    """
    await db.execute(text("LOCK TABLE events IN SHARE ROW EXCLUSIVE MODE"))


async def next_version(db: AsyncSession) -> int:
    # The caller holds lock_event_writes. Rollbacks leave gaps, never late rows.
    result = await db.execute(select(EVENT_VERSIONS.next_value()))
    return result.scalar_one()
