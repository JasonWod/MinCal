"""US-004 用户表与注册登录回归测试（无需真实数据库）。

覆盖验收标准：
  * User 模型含 password_hash / salt / token_version / is_active，username 数据库级 UNIQUE
  * 注册成功；重复用户名 409
  * 登录成功（JWT 载荷含 user_id 与 token_version）/ 失败（401 统一文案）
  * bcrypt 哈希落库，不存明文
  * POST /auth/logout：有效令牌 200，无/坏令牌 401
  * 首次启动无用户时自动创建 admin，密码满足默认策略
"""
import uuid

import pytest

pytest.importorskip("httpx", reason="需要 httpx（FastAPI TestClient 依赖）")

from jose import jwt as jose_jwt  # noqa: E402

from fastapi.testclient import TestClient  # noqa: E402

from app.auth import router as auth_router  # noqa: E402
from app.auth.password_policy import LoginGuard, check_password_strength  # noqa: E402
from app.auth.tokens import hash_password, verify_password  # noqa: E402
from app.config import get_settings  # noqa: E402
from app.db.init_db import _USER_MIGRATIONS, ensure_default_admin, generate_default_password  # noqa: E402
from app.db.models import User  # noqa: E402
from app.db.session import get_db  # noqa: E402
from app.auth.deps import get_current_user  # noqa: E402
from app.main import app  # noqa: E402

VALID_PASSWORD = "Str1nggg12345"


class _FakeResult:
    def __init__(self, user=None, count=0):
        self._user = user
        self._count = count

    def scalar_one_or_none(self):
        return self._user

    def scalar(self):
        return self._count


class FakeSession:
    """最小 AsyncSession 替身：预置用户表 + 记录 add/commit。"""

    def __init__(self, users=None, count=None):
        self._users = users or {}
        self._count = count
        self.added = []
        self.commits = 0

    async def execute(self, stmt, *args, **kwargs):
        if self._count is not None:
            return _FakeResult(count=self._count)
        # 与既有用例一致：按“唯一预置用户”匹配查询
        user = next(iter(self._users.values()), None) if len(self._users) == 1 else None
        return _FakeResult(user=user)

    def add(self, obj):
        self.added.append(obj)

    async def commit(self):
        self.commits += 1

    async def rollback(self):
        return None

    async def refresh(self, obj):
        # 模拟 flush 后由默认值/数据库回填的字段
        if getattr(obj, "id", None) is None:
            obj.id = uuid.uuid4()
        if getattr(obj, "color", None) is None:
            obj.color = "#4F46E5"
        if getattr(obj, "token_version", None) is None:
            obj.token_version = 1
        if getattr(obj, "is_active", None) is None:
            obj.is_active = True


def _register_payload(username="alice", password=VALID_PASSWORD):
    return {"username": username, "password": password, "display_name": "Alice"}


@pytest.fixture()
def session():
    s = FakeSession()
    app.dependency_overrides[get_db] = lambda: s
    return s


@pytest.fixture()
def client(session):
    yield TestClient(app)
    app.dependency_overrides.clear()
    # 全新 guard，避免用例间限速/锁定串扰
    auth_router.login_guard = LoginGuard()


# ---------- 模型字段与数据库级 UNIQUE ----------
def test_user_model_has_required_columns():
    cols = User.__table__.c
    for name in ("password_hash", "salt", "token_version", "is_active"):
        assert name in cols, f"users 表缺少 {name} 列"
    assert cols.username.unique is True, "username 必须数据库级 UNIQUE"


def test_init_db_contains_column_migrations():
    sql = " ".join(_USER_MIGRATIONS)
    for col in ("salt", "token_version", "is_active"):
        assert f"ADD COLUMN IF NOT EXISTS {col}" in sql


# ---------- 注册 ----------
def test_register_success(client, session):
    r = client.post("/auth/register", json=_register_payload())
    assert r.status_code == 201
    body = r.json()
    assert body["username"] == "alice"
    assert len(session.added) == 1
    assert session.commits == 1


@pytest.mark.parametrize("extra, expected", [
    ({}, "alice"),
    ({"display_name": None}, "alice"),
    ({"display_name": "  \t　"}, "alice"),
    ({"display_name": " 本地用户 "}, "alice"),
    ({"display_name": "本地账户"}, "alice"),
    ({"display_name": "本地账号"}, "alice"),
    ({"display_name": "我"}, "alice"),
    ({"display_name": " 我是小王 "}, "我是小王"),
])
def test_register_uses_real_display_name(client, session, monkeypatch, extra, expected):
    monkeypatch.setattr(auth_router, "hash_password", lambda _: "unused")
    monkeypatch.setattr(auth_router, "extract_salt", lambda _: "unused")
    payload = {"username": "alice", "password": VALID_PASSWORD, **extra}
    response = client.post("/auth/register", json=payload)
    assert response.status_code == 201
    assert response.json()["display_name"] == session.added[0].display_name == expected


def test_login_and_me_correct_pre_migration_profile(client, session, monkeypatch):
    user = User(
        id=uuid.uuid4(), username="alice", display_name="  本地账户 ",
        password_hash="unused", timezone="UTC", color="#4F46E5",
    )
    session._users["alice"] = user
    monkeypatch.setattr(auth_router, "verify_password", lambda *_: True)
    response = client.post("/auth/login", json={"username": "alice", "password": VALID_PASSWORD})
    assert response.status_code == 200
    assert response.json()["display_name"] == "alice"
    app.dependency_overrides[get_current_user] = lambda: user
    assert client.get("/auth/me").json()["display_name"] == "alice"


def test_profile_updates_require_auth_and_only_accept_profile_fields(client):
    assert client.patch("/auth/me", json={"display_name": "New"}).status_code == 401
    app.dependency_overrides[get_current_user] = lambda: User(username="alice")
    for payload in ({}, {"color": "red"}, {"color": None}, {"color": "#abcdef00"}, {"display_name": "x" * 129}, {"display_name": "New", "username": "bob"}):
        assert client.patch("/auth/me", json=payload).status_code == 422


def test_register_duplicate_username_returns_409(client):
    existing = User(username="alice", password_hash=hash_password(VALID_PASSWORD), display_name="A")
    app.dependency_overrides[get_db] = lambda: FakeSession({"alice": existing})
    r = client.post("/auth/register", json=_register_payload())
    assert r.status_code == 409
    assert r.json()["detail"] == "用户名已存在"


def test_register_stores_bcrypt_hash_not_plaintext(client, session):
    client.post("/auth/register", json=_register_payload())
    user = session.added[0]
    assert user.password_hash.startswith("$2"), "应使用 bcrypt 哈希（$2 前缀）"
    assert VALID_PASSWORD not in user.password_hash, "不得存明文"
    assert verify_password(VALID_PASSWORD, user.password_hash)
    assert user.salt.startswith("$2"), "salt 列应记录 bcrypt 盐前缀"
    assert user.token_version == 1 and user.is_active is True


# ---------- 登录 ----------
def _seeded_client(users, monkeypatch):
    monkeypatch.setattr(auth_router, "login_guard", LoginGuard())
    app.dependency_overrides[get_db] = lambda: FakeSession(users)
    return TestClient(app)


def test_login_success_token_payload(client, monkeypatch):
    user = User(
        id=uuid.uuid4(), username="alice",
        password_hash=hash_password(VALID_PASSWORD), display_name="Alice",
        token_version=3,
    )
    c = _seeded_client({"alice": user}, monkeypatch)
    r = c.post("/auth/login", json={"username": "alice", "password": VALID_PASSWORD})
    assert r.status_code == 200
    pair = r.json()
    settings = get_settings()
    payload = jose_jwt.decode(pair["access_token"], settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    assert payload["user_id"] == str(user.id)
    assert payload["token_version"] == 3
    refresh_payload = jose_jwt.decode(pair["refresh_token"], settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    assert refresh_payload["user_id"] == str(user.id)
    assert refresh_payload["token_version"] == 3
    app.dependency_overrides.clear()


def test_login_wrong_password_returns_unified_401(client, monkeypatch):
    user = User(
        id=uuid.uuid4(), username="alice",
        password_hash=hash_password(VALID_PASSWORD), display_name="Alice",
    )
    c = _seeded_client({"alice": user}, monkeypatch)
    r = c.post("/auth/login", json={"username": "alice", "password": "WrongPass12345"})
    assert r.status_code == 401
    assert r.json()["detail"] == "用户名或密码错误"
    app.dependency_overrides.clear()


def test_login_unknown_user_same_message(client, monkeypatch):
    c = _seeded_client({}, monkeypatch)
    r = c.post("/auth/login", json={"username": "ghost", "password": VALID_PASSWORD})
    assert r.status_code == 401
    assert r.json()["detail"] == "用户名或密码错误"
    app.dependency_overrides.clear()


# ---------- 登出 ----------
def test_logout_requires_valid_token(client):
    assert client.post("/auth/logout").status_code == 401
    assert client.post(
        "/auth/logout", headers={"Authorization": "Bearer garbage"}
    ).status_code == 401
    from app.auth.tokens import create_access_token

    token = create_access_token(uuid.uuid4(), "alice")
    r = client.post("/auth/logout", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 200
    assert r.json()["detail"] == "已登出"


# ---------- 默认管理员引导 ----------
def test_generate_default_password_meets_policy():
    assert check_password_strength(generate_default_password()) == []


def test_ensure_default_admin_creates_admin_when_empty(caplog):
    import asyncio
    import logging

    session = FakeSession(count=0)
    with caplog.at_level(logging.WARNING, logger="mincal.db"):
        user = asyncio.run(ensure_default_admin(session))
    assert user is not None
    assert user.username == "admin"
    assert user.is_active is True
    assert user.password_hash.startswith("$2")
    # 初始密码在启动日志中提示一次，且能被 bcrypt 校验
    password = caplog.text.split("初始密码：", 1)[1].split(" ", 1)[0]
    assert verify_password(password, user.password_hash)
    assert session.commits == 1


def test_ensure_default_admin_noop_when_users_exist():
    import asyncio

    session = FakeSession(count=1)
    user = asyncio.run(ensure_default_admin(session))
    assert user is None
    assert session.added == []
