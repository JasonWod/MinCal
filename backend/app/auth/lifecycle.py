"""令牌生命周期数据操作（US-008）。

refresh token 只存 HMAC 摘要；family_id 内轮换；重用已吊销令牌时整族吊销。
数据库操作集中在此模块，便于测试用替身替换。
"""
import uuid as uuid_lib
from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from app.auth.tokens import hash_refresh_token
from app.config import get_settings
from app.db.models import RefreshToken, User

settings = get_settings()


async def load_user(db, user_id: uuid_lib.UUID):
    result = await db.execute(select(User).where(User.id == user_id))
    return result.scalar_one_or_none()


async def load_token_row(db, token_hash: str):
    result = await db.execute(select(RefreshToken).where(RefreshToken.token_hash == token_hash))
    return result.scalar_one_or_none()


async def store_token(db, user_id: uuid_lib.UUID, family_id: uuid_lib.UUID, raw_token: str) -> RefreshToken:
    """入库一条新的 refresh token（只存摘要）。"""
    row = RefreshToken(
        user_id=user_id,
        token_hash=hash_refresh_token(raw_token),
        family_id=family_id,
        expires_at=datetime.now(timezone.utc) + timedelta(days=settings.refresh_expire_days),
        revoked_at=None,
    )
    db.add(row)
    await db.commit()
    return row


async def revoke_family(db, family_id: uuid_lib.UUID) -> int:
    """吊销整个 family（重用检测 / 整族失效）。返回被吊销的行数。"""
    result = await db.execute(select(RefreshToken).where(RefreshToken.family_id == family_id))
    now = datetime.now(timezone.utc)
    count = 0
    for row in result.scalars().all():
        if row.revoked_at is None:
            row.revoked_at = now
            count += 1
    await db.commit()
    return count


async def revoke_user_tokens(db, user_id: uuid_lib.UUID) -> int:
    """吊销该用户全部未吊销的 refresh token（logout-all）。"""
    result = await db.execute(select(RefreshToken).where(RefreshToken.user_id == user_id))
    now = datetime.now(timezone.utc)
    count = 0
    for row in result.scalars().all():
        if row.revoked_at is None:
            row.revoked_at = now
            count += 1
    await db.commit()
    return count