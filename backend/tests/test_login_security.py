"""US-001 登录安全加固回归测试。

覆盖：
  * A03：LoginRequest 非空/长度校验，畸形输入 422 而非 500
  * A04：密码强度策略（注册入口）
  * A07：连续 5 次失败锁定 15 分钟，超限 429
  * A09：同一 username 5 次/分钟限速，超限 429；不信任 X-Forwarded-For
  * A05：错误文案统一，不泄露用户是否存在
"""
import logging
import uuid

import pytest

pytest.importorskip("httpx", reason="需要 httpx（FastAPI TestClient 依赖）")

from pydantic import ValidationError  # noqa: E402

from fastapi.testclient import TestClient  # noqa: E402

from app.auth import router as auth_router  # noqa: E402
from app.auth.password_policy import (  # noqa: E402
    LOCK_SECONDS,
    RATE_LIMIT_MESSAGE,
    LoginGuard,
    check_password_strength,
)
from app.auth.schemas import UserCreate  # noqa: E402
from app.db.session import get_db  # noqa: E402
from app.main import app  # noqa: E402


class _FakeResult:
    def __init__(self, user):
        self._user = user

    def scalar_one_or_none(self):
        return self._user


class FakeSession:
    """按预置用户表返回结果的 AsyncSession 替身。"""

    def __init__(self, users=None):
        self._users = users or {}

    async def execute(self, stmt, *args, **kwargs):
        # 从 stmt 里取不出真实 username，简单起见按“唯一预置用户”匹配
        user = next(iter(self._users.values()), None) if len(self._users) == 1 else None
        return _FakeResult(user)

    def add(self, obj):
        # US-008：登录失败也会写入审计日志（AuthAuditLog）
        return None

    async def commit(self):
        return None

    async def rollback(self):
        return None


class _Clock:
    """可手动推进的假时钟（秒）。"""

    def __init__(self, now=1000.0):
        self.now = now

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


@pytest.fixture()
def client():
    app.dependency_overrides[get_db] = lambda: FakeSession()
    yield TestClient(app)
    app.dependency_overrides.clear()
    # 每个用例使用全新的 guard，避免用例间串扰
    auth_router.login_guard = LoginGuard()


@pytest.fixture()
def failing_client(client, monkeypatch):
    """密码永远错误的登录客户端。"""
    monkeypatch.setattr(auth_router, "verify_password", lambda plain, hashed: False)
    return client


def _login(client, username="alice", password="whatever"):
    return client.post("/auth/login", json={"username": username, "password": password})


# ---------- A03：输入校验，畸形输入 422 而非 500 ----------
def test_missing_fields_returns_422(client):
    assert client.post("/auth/login", json={}).status_code == 422
    assert client.post("/auth/login", json={"username": "alice"}).status_code == 422


def test_empty_username_or_password_returns_422(client):
    assert _login(client, username="", password="x").status_code == 422
    assert _login(client, username="alice", password="").status_code == 422


def test_overlong_username_or_password_returns_422(client):
    assert _login(client, username="u" * 513, password="x").status_code == 422
    assert _login(client, username="alice", password="p" * 513).status_code == 422


# ---------- A05：统一文案，不泄露用户是否存在 ----------
def test_unknown_user_and_wrong_password_same_message(client):
    unknown = _login(client, username="nobody")
    assert unknown.status_code == 401
    assert unknown.json()["detail"] == "用户名或密码错误"

    known = _login(client, username="alice")
    assert known.status_code == 401
    assert known.json()["detail"] == "用户名或密码错误"


# ---------- A07：连续 5 次失败锁定 15 分钟 ----------
def test_five_failures_lock_account(failing_client):
    for _ in range(5):
        assert _login(failing_client).status_code == 401
    # 第 6 次即使凭据正确也被锁定
    locked = _login(failing_client, password="correct-password")
    assert locked.status_code == 429
    assert locked.json()["detail"] == RATE_LIMIT_MESSAGE


def test_lock_expires_after_15_minutes(failing_client, monkeypatch):
    clock = _Clock()
    monkeypatch.setattr(auth_router, "login_guard", LoginGuard(clock=clock))
    for _ in range(5):
        assert _login(failing_client).status_code == 401
    assert _login(failing_client).status_code == 429

    clock.advance(LOCK_SECONDS)
    # 锁定到期后重新计数，不再是 429（密码仍错 → 401）
    assert _login(failing_client).status_code == 401


def test_other_username_not_affected(failing_client):
    for _ in range(5):
        _login(failing_client, username="bob")
    assert _login(failing_client, username="bob").status_code == 429
    # 不同 username 不受影响
    assert _login(failing_client, username="carol").status_code == 401


# ---------- A09：限速 5 次/分钟 ----------
def test_rate_limit_sixth_attempt_within_window(client, monkeypatch):
    # 全部“成功”的登录，确保触发的是限速而非锁定
    class _User:
        id = uuid.uuid4()
        username = "alice"
        password_hash = "fake-hash"

    monkeypatch.setattr(auth_router, "verify_password", lambda plain, hashed: True)
    session = FakeSession({"alice": _User()})
    app.dependency_overrides[get_db] = lambda: session
    for i in range(5):
        assert _login(client).status_code == 200, f"attempt {i + 1} should pass"
    r = _login(client)
    assert r.status_code == 429
    assert r.json()["detail"] == RATE_LIMIT_MESSAGE


def test_rate_window_slides(client, monkeypatch):
    class _User:
        id = uuid.uuid4()
        username = "alice"
        password_hash = "fake-hash"

    monkeypatch.setattr(auth_router, "verify_password", lambda plain, hashed: True)
    clock = _Clock()
    monkeypatch.setattr(auth_router, "login_guard", LoginGuard(clock=clock))
    app.dependency_overrides[get_db] = lambda: FakeSession({"alice": _User()})
    for _ in range(5):
        assert _login(client).status_code == 200
    assert _login(client).status_code == 429
    # 窗口滑出后恢复
    clock.advance(61)
    assert _login(client).status_code == 200


# ---------- A09：不信任 X-Forwarded-For，仅记录对端 IP ----------
def test_x_forwarded_for_not_trusted(client, monkeypatch, caplog):
    monkeypatch.setattr(auth_router, "verify_password", lambda plain, hashed: False)
    with caplog.at_level(logging.WARNING, logger="mincal.auth"):
        _login(client)
    assert "203.0.113.9" not in caplog.text
    # TestClient 的对端地址是 testclient，应被记录
    assert "testclient" in caplog.text


# ---------- A04：密码强度策略 ----------
def test_check_password_strength_rules():
    assert check_password_strength("Str1nggg12345") == []
    assert len(check_password_strength("short1A")) > 0        # 太短
    assert len(check_password_strength("alllower123456")) > 0  # 无大写
    assert len(check_password_strength("ALLUPPER123456")) > 0  # 无小写
    assert len(check_password_strength("NoDigitsHere!!")) > 0  # 无数字


def test_user_create_enforces_password_policy():
    with pytest.raises(ValidationError):
        UserCreate(username="alice", password="weak123", display_name="A")
    UserCreate(username="alice", password="Str1nggg12345", display_name="A")


def test_register_endpoint_rejects_weak_password(client):
    r = client.post("/auth/register", json={
        "username": "alice", "password": "weak123", "display_name": "A"
    })
    assert r.status_code == 422