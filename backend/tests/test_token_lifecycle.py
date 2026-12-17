"""US-008 令牌生命周期与审计回归测试（无需真实数据库）。

覆盖验收标准：
  * deps 校验 JWT 时比对 user.token_version，不一致返回 401
  * POST /auth/logout-all：token_version 递增 + 吊销全部 refresh token + 审计
  * refresh 轮换：旧 token 标记 revoked，同 family_id 签发新 token
  * 重用已吊销 token：整族吊销 + 审计
  * 过期 / 已吊销的 refresh token 返回 401
  * 审计事件类型受限且绝不记录密码
"""
import asyncio
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

pytest.importorskip("httpx", reason="需要 httpx（FastAPI TestClient 依赖）")

from fastapi import HTTPException, Response  # noqa: E402
from jose import jwt as jose_jwt  # noqa: E402

from app.auth import lifecycle  # noqa: E402
from app.auth import router as auth_router  # noqa: E402
from app.auth.audit import ALLOWED_EVENTS  # noqa: E402
from app.auth.deps import resolve_access_user  # noqa: E402
from app.auth.password_policy import LoginGuard  # noqa: E402
from app.auth.router import login, logout_all, refresh  # noqa: E402
from app.auth.schemas import LoginRequest, RefreshRequest  # noqa: E402
from app.auth.tokens import (  # noqa: E402
    create_access_token,
    create_refresh_token,
    hash_refresh_token,
    verify_password,
)
from app.config import get_settings  # noqa: E402
from app.db.init_db import _AUTH_MIGRATIONS  # noqa: E402
from app.db.models import AuthAuditLog, RefreshToken, User  # noqa: E402

SETTINGS = get_settings()


class _Result:
    def __init__(self, user=None, rows=None):
        self._user = user
        self._rows = rows or []

    def scalar_one_or_none(self):
        return self._user

    def scalars(self):
        return SimpleNamespace(all=lambda: self._rows)


class FakeSession:
    def __init__(self, user=None):
        self.user = user
        self.added = []
        self.commits = 0

    async def execute(self, stmt, *args, **kwargs):
        return _Result(self.user)

    def add(self, obj):
        self.added.append(obj)

    async def commit(self):
        self.commits += 1

    async def rollback(self):
        return None


def _request(ip="203.0.113.5"):
    return SimpleNamespace(client=SimpleNamespace(host=ip))


def _audits(db):
    return [a for a in db.added if isinstance(a, AuthAuditLog)]


def _user(username="alice", version=1):
    user = User(username=username, display_name="Alice", token_version=version)
    user.id = uuid.uuid4()
    user.password_hash = "$2b$12$fakehash"
    return user


# ---------- A02：token_version 与库中不一致 -> 401 ----------
def test_deps_version_mismatch_returns_401():
    user = _user(version=2)
    stale = create_access_token(user.id, "alice", token_version=1)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(resolve_access_user(stale, FakeSession(user=user)))
    assert exc.value.status_code == 401


def test_deps_version_match_passes():
    user = _user(version=2)
    token = create_access_token(user.id, "alice", token_version=2)
    assert asyncio.run(resolve_access_user(token, FakeSession(user=user))) is user


# ---------- 表结构与迁移 ----------
def test_refresh_token_and_audit_model_columns():
    rt = RefreshToken.__table__.c
    for name in ("id", "user_id", "token_hash", "family_id", "expires_at", "revoked_at"):
        assert name in rt, f"refresh_tokens 缺少 {name}"
    assert rt.token_hash.unique is True
    al = AuthAuditLog.__table__.c
    for name in ("timestamp", "event_type", "username", "ip", "detail"):
        assert name in al, f"auth_audit_logs 缺少 {name}"


def test_auth_migrations_are_idempotent():
    sql = " ".join(_AUTH_MIGRATIONS)
    assert "CREATE TABLE IF NOT EXISTS refresh_tokens" in sql
    assert "CREATE TABLE IF NOT EXISTS auth_audit_logs" in sql
    assert "refresh_tokens_token_hash_unq" in sql
    assert "IF NOT EXISTS" in sql


# ---------- logout-all ----------
def test_logout_all_increments_version_and_revokes(monkeypatch):
    user = _user(version=1)
    db = FakeSession(user=user)
    revoked = []

    async def fake_revoke(d, uid):
        revoked.append(uid)

    monkeypatch.setattr(lifecycle, "revoke_user_tokens", fake_revoke)
    result = asyncio.run(logout_all(request=_request(), user=user, db=db))
    assert user.token_version == 2
    assert revoked == [user.id]
    audits = _audits(db)
    assert len(audits) == 1
    assert audits[0].event_type == "token_revoke"
    assert "logout-all" in audits[0].detail
    assert result["detail"]


# ---------- refresh 轮换 ----------
def test_refresh_rotation_same_family(monkeypatch):
    user = _user(version=5)
    fid = uuid.uuid4()
    row = RefreshToken(
        user_id=user.id, token_hash="old-hash", family_id=fid,
        expires_at=datetime.now(timezone.utc) + timedelta(days=1),
    )
    stored = []

    async def fake_load_user(db, uid):
        return user

    async def fake_load_row(db, token_hash):
        return row

    async def fake_store(db, uid, family_id, raw):
        stored.append((uid, family_id, raw))

    monkeypatch.setattr(lifecycle, "load_user", fake_load_user)
    monkeypatch.setattr(lifecycle, "load_token_row", fake_load_row)
    monkeypatch.setattr(lifecycle, "store_token", fake_store)

    jwt_token = create_refresh_token(user.id, 5, family_id=str(fid))
    db = FakeSession(user=user)
    pair = asyncio.run(refresh(RefreshRequest(refresh_token=jwt_token), _request(), db))
    assert row.revoked_at is not None, "旧 token 应被标记 revoked"
    assert stored and stored[0][1] == fid, "新 token 应落在同一 family"
    payload = jose_jwt.decode(pair.refresh_token, SETTINGS.jwt_secret, algorithms=[SETTINGS.jwt_algorithm])
    assert payload["jti"] == str(fid)
    assert payload["token_version"] == 5
    assert _audits(db)[0].event_type == "token_revoke"


def refresh_router_call(jwt_token, db):
    from app.auth.router import refresh
    return refresh(RefreshRequest(refresh_token=jwt_token), _request(), db)


# ---------- 重用检测：整族吊销 ----------
def test_reuse_revokes_whole_family(monkeypatch):
    user = _user(version=1)
    fid = uuid.uuid4()
    row = RefreshToken(
        user_id=user.id, token_hash="old-hash", family_id=fid,
        expires_at=datetime.now(timezone.utc) + timedelta(days=1),
        revoked_at=datetime.now(timezone.utc) - timedelta(minutes=5),
    )
    revoked = []

    async def fake_load_user(db, uid):
        return user

    async def fake_load_row(db, token_hash):
        return row

    async def fake_revoke_family(db, family_id):
        revoked.append(family_id)

    monkeypatch.setattr(lifecycle, "load_user", fake_load_user)
    monkeypatch.setattr(lifecycle, "load_token_row", fake_load_row)
    monkeypatch.setattr(lifecycle, "revoke_family", fake_revoke_family)

    jwt_token = create_refresh_token(user.id, 1, family_id=str(fid))
    db = FakeSession(user=user)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(refresh(RefreshRequest(refresh_token=jwt_token), _request(), db))
    assert exc.value.status_code == 401
    assert revoked == [fid]
    audits = _audits(db)
    assert audits and "reuse" in audits[0].detail


# ---------- 过期 refresh token -> 401 ----------
def test_expired_refresh_token_returns_401():
    payload = {
        "sub": str(uuid.uuid4()),
        "token_version": 1,
        "type": "refresh",
        "exp": datetime.now(timezone.utc) - timedelta(hours=1),
    }
    token = jose_jwt.encode(payload, SETTINGS.jwt_secret, algorithm=SETTINGS.jwt_algorithm)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(refresh(RefreshRequest(refresh_token=token), _request(), FakeSession()))
    assert exc.value.status_code == 401


def test_unknown_token_row_returns_401(monkeypatch):
    user = _user(version=1)

    async def fake_load_user(db, uid):
        return user

    async def fake_load_row(db, token_hash):
        return None

    monkeypatch.setattr(lifecycle, "load_user", fake_load_user)
    monkeypatch.setattr(lifecycle, "load_token_row", fake_load_row)
    jwt_token = create_refresh_token(user.id, 1)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(refresh(RefreshRequest(refresh_token=jwt_token), _request(), FakeSession()))
    assert exc.value.status_code == 401


# ---------- 审计：登录成功/失败，绝不记录密码 ----------
def test_login_success_writes_audit(monkeypatch):
    user = _user(version=1)
    db = FakeSession(user=user)
    monkeypatch.setattr(auth_router, "login_guard", LoginGuard())
    monkeypatch.setattr(auth_router, "verify_password", lambda plain, hashed: True)
    stored = []

    async def fake_store(db_, uid, family_id, raw):
        stored.append(raw)

    monkeypatch.setattr(lifecycle, "store_token", fake_store)
    pair = asyncio.run(login(LoginRequest(username="alice", password="whatever"), _request(), Response(), db))
    audits = _audits(db)
    assert [a.event_type for a in audits] == ["login_success"]
    assert audits[0].ip == "203.0.113.5"
    # 登录会开启新 family 并签发 JWT
    assert stored and jose_jwt.decode(pair.refresh_token, SETTINGS.jwt_secret, algorithms=[SETTINGS.jwt_algorithm])["type"] == "refresh"
    # 绝不记录密码
    assert "whatever" not in str([a.detail for a in audits])


def test_login_failure_writes_audit_without_password(monkeypatch):
    user = _user(version=1)
    db = FakeSession(user=user)
    monkeypatch.setattr(auth_router, "login_guard", LoginGuard())
    monkeypatch.setattr(auth_router, "verify_password", lambda plain, hashed: False)
    with pytest.raises(HTTPException):
        asyncio.run(login(LoginRequest(username="alice", password="secret-pass123"), _request(), Response(), db))
    audits = _audits(db)
    assert [a.event_type for a in audits] == ["login_failure"]
    assert audits[0].detail == "invalid credentials"
    assert "secret-pass123" not in str(audits[0].detail)


# ---------- 审计事件类型白名单 ----------
def test_allowed_events_set():
    assert set(ALLOWED_EVENTS) == {
        "login_success", "login_failure", "logout", "password_change", "token_revoke"
    }


def test_log_audit_event_rejects_unknown_type():
    async def _run():
        from app.auth.audit import log_audit_event
        with pytest.raises(ValueError):
            await log_audit_event(FakeSession(), "not_an_event", "alice", "1.2.3.4")

    asyncio.run(_run())


# ---------- hash_refresh_token ----------
def test_hash_refresh_token_is_stable_and_opaque():
    token = create_refresh_token(uuid.uuid4(), 1)
    h = hash_refresh_token(token)
    assert h == hash_refresh_token(token)
    assert len(h) == 64 and token not in h