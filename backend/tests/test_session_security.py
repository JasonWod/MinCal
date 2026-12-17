"""US-012 会话安全回归测试：HttpOnly cookie + double-submit CSRF（无需真实数据库）。

覆盖验收标准：
  * login/register 成功后签发 HttpOnly、SameSite=Lax 会话 cookie（开发环境无 Secure，
    MINCAL_SECURE_COOKIES=true 时带 Secure）；csrf_token cookie 非 HttpOnly（前端要读）
  * 带会话 cookie 的非 GET 请求：X-CSRF-Token 缺失 / 与 cookie 不匹配 -> 403
  * GET/OPTIONS 与豁免端点（/health、/auth/login 等）不受 CSRF 约束
  * logout 清除 cookie 并吊销本次登录的 family（复用 US-008 revoke_family）
  * 过渡期：无会话 cookie 的纯 Bearer 客户端不受 CSRF 影响（未登录 POST 仍 401）
"""
import uuid

import pytest

pytest.importorskip("httpx", reason="需要 httpx（FastAPI TestClient 依赖）")

from fastapi.testclient import TestClient  # noqa: E402
from jose import jwt as jose_jwt  # noqa: E402

from app.auth import lifecycle  # noqa: E402
from app.auth import router as auth_router  # noqa: E402
from app.auth.csrf import CSRF_COOKIE, SESSION_COOKIE  # noqa: E402
from app.auth.password_policy import LoginGuard  # noqa: E402
from app.config import get_settings  # noqa: E402
from app.db.models import User  # noqa: E402
from app.db.session import get_db  # noqa: E402
from app.main import app  # noqa: E402

SETTINGS = get_settings()


class _Result:
    def __init__(self, user=None):
        self._user = user

    def scalar_one_or_none(self):
        return self._user


class FakeSession:
    """最小 AsyncSession 替身：登录查询返回预置用户，其余操作只记录。"""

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

    async def refresh(self, obj):
        # 模拟真实 DB：插入后回填主键与列默认值
        if getattr(obj, "id", None) is None:
            obj.id = uuid.uuid4()
        if getattr(obj, "color", None) is None:
            obj.color = "#4F46E5"
        return None


def _user(username="alice", version=1):
    user = User(username=username, display_name="Alice", token_version=version)
    user.id = uuid.uuid4()
    user.password_hash = "$2b$12$fakehash"
    return user


class FixtureClient:
    """封装 TestClient 并注入登录所需的全部替身。"""

    def __init__(self, user):
        app.dependency_overrides[get_db] = lambda: FakeSession(user=user)
        self.client = TestClient(app)
        self.user = user

    def login(self):
        return self.client.post(
            "/auth/login", json={"username": self.user.username, "password": "whatever123"}
        )

    def csrf_header(self):
        """从 cookie jar 取当前 CSRF token，组装合法请求头。"""
        return {"X-CSRF-Token": self.client.cookies.get(CSRF_COOKIE, "")}

    def close(self):
        app.dependency_overrides.clear()


def _login_client(monkeypatch, user=None):
    """构造「密码永远正确」的 FixtureClient，并完成一次登录（种下 cookie）。"""
    monkeypatch.setattr(auth_router, "login_guard", LoginGuard())
    monkeypatch.setattr(auth_router, "verify_password", lambda plain, hashed: True)

    async def fake_store_token(db, uid, family_id, raw):
        return None

    monkeypatch.setattr(lifecycle, "store_token", fake_store_token)
    client = FixtureClient(user or _user())
    client.login()
    return client


@pytest.fixture(autouse=True)
def _cleanup_overrides():
    yield
    app.dependency_overrides.clear()


def _set_cookie_map(response):
    """把 Set-Cookie 头解析成 {name: {flags...}}，flags 值统一小写。"""
    out = {}
    for raw in response.headers.get_list("set-cookie"):
        parts = [p.strip() for p in raw.split(";")]
        name, _, value = parts[0].partition("=")
        flags = {}
        for part in parts[1:]:
            key, _, val = part.partition("=")
            flags[key.strip().lower()] = val.strip().lower()
        out[name.lower()] = {"value": value, "flags": flags}
    return out


# ---------- cookie 属性 ----------
def test_login_sets_httponly_samesite_lax_session_cookie(monkeypatch):
    client = _login_client(monkeypatch)
    r = client.login()
    assert r.status_code == 200
    cookies = _set_cookie_map(r)
    assert SESSION_COOKIE in cookies, "登录必须签发会话 cookie"
    flags = cookies[SESSION_COOKIE]["flags"]
    assert "httponly" in flags, "会话 cookie 必须 HttpOnly"
    assert flags.get("samesite") == "lax"
    assert "secure" not in flags, "开发环境默认不得带 Secure"
    # 会话 cookie 内容即 access token（含 family_id，供 logout 精确吊销）
    payload = jose_jwt.decode(
        cookies[SESSION_COOKIE]["value"], SETTINGS.jwt_secret, algorithms=[SETTINGS.jwt_algorithm]
    )
    assert payload["type"] == "access"
    assert payload.get("fid"), "会话 cookie 的 JWT 应携带 family_id"
    client.close()


def test_login_sets_readable_csrf_cookie(monkeypatch):
    client = _login_client(monkeypatch)
    r = client.login()
    cookies = _set_cookie_map(r)
    assert CSRF_COOKIE in cookies
    flags = cookies[CSRF_COOKIE]["flags"]
    # double-submit 需要前端 JS 读取该 cookie 值放进请求头，故不能 HttpOnly
    assert "httponly" not in flags
    assert flags.get("samesite") == "lax"
    # 令牌源必须是 secrets.token_urlsafe 风格（URL-safe 字符集，长度充足）
    token = cookies[CSRF_COOKIE]["value"]
    assert len(token) >= 32
    client.close()


def test_secure_flag_follows_config(monkeypatch):
    monkeypatch.setattr(SETTINGS, "mincal_secure_cookies", True)
    client = _login_client(monkeypatch)
    r = client.login()
    cookies = _set_cookie_map(r)
    assert "secure" in cookies[SESSION_COOKIE]["flags"]
    assert "secure" in cookies[CSRF_COOKIE]["flags"]
    client.close()


def test_register_sets_session_cookies(monkeypatch):
    client = FixtureClient(None)
    r = client.client.post(
        "/auth/register",
        json={"username": "newuser", "password": "Str1nggg12345", "display_name": "N"},
    )
    assert r.status_code == 201
    cookies = _set_cookie_map(r)
    assert SESSION_COOKIE in cookies
    assert "httponly" in cookies[SESSION_COOKIE]["flags"]
    assert CSRF_COOKIE in cookies
    client.close()


# ---------- CSRF：缺失 / 不匹配 -> 403 ----------
def test_csrf_missing_returns_403(monkeypatch):
    client = _login_client(monkeypatch)
    client.login()
    assert SESSION_COOKIE in client.client.cookies
    # 有会话 cookie 但请求没带 X-CSRF-Token 头 -> 403
    r = client.client.post("/events", json={"title": "x"})
    assert r.status_code == 403
    assert "CSRF" in r.json()["detail"]
    client.close()


def test_csrf_mismatch_returns_403(monkeypatch):
    client = _login_client(monkeypatch)
    client.login()
    r = client.client.post(
        "/events", json={"title": "x"}, headers={"X-CSRF-Token": "totally-wrong-token"}
    )
    assert r.status_code == 403
    client.close()


def test_csrf_match_passes_to_route(monkeypatch):
    client = _login_client(monkeypatch)
    client.login()
    # 头与 cookie 一致：CSRF 放行；无 Authorization 头 -> 业务层 401（而非 403）
    r = client.client.post("/events", json={"title": "x"}, headers=client.csrf_header())
    assert r.status_code == 401
    client.close()


def test_safe_methods_exempt_from_csrf(monkeypatch):
    client = _login_client(monkeypatch)
    client.login()
    # GET 不要求 CSRF 头（无凭证则业务层 401，但绝不能是 403）
    r = client.client.get(
        "/events", params={"start": "2026-01-01T00:00:00Z", "end": "2026-01-02T00:00:00Z"}
    )
    assert r.status_code != 403
    client.close()


def test_bearer_only_client_not_blocked_by_csrf(monkeypatch):
    # 过渡期契约：无会话 cookie 的纯 Bearer/API 客户端不受 CSRF 中间件影响，
    # 未登录 POST /events 仍按 US-004/US-008 的鉴权语义返回 401。
    client = FixtureClient(None)
    r = client.client.post("/events", json={"title": "x"})
    assert r.status_code == 401
    client.close()


def test_exempt_paths_skip_csrf(monkeypatch):
    # /auth/login 属豁免端点（cookie 的签发点），坏凭证应 401 而非 403
    monkeypatch.setattr(auth_router, "login_guard", LoginGuard())
    monkeypatch.setattr(auth_router, "verify_password", lambda plain, hashed: False)
    client = FixtureClient(None)
    r = client.client.post(
        "/auth/login", json={"username": "ghost", "password": "Str1nggg12345"}
    )
    assert r.status_code == 401
    client.close()


# ---------- logout：清 cookie + 吊销 family ----------
def test_logout_clears_cookies_and_revokes_family(monkeypatch):
    client = _login_client(monkeypatch)
    client.login()
    assert SESSION_COOKIE in client.client.cookies

    revoked = []

    async def fake_revoke_family(db, family_id):
        revoked.append(family_id)

    monkeypatch.setattr(lifecycle, "revoke_family", fake_revoke_family)

    # 无 Authorization 头：从会话 cookie 取令牌（US-012 新语义）；
    # 会话存在 -> 必须带 CSRF 头（double-submit 对 logout 同样生效）
    r = client.client.post("/auth/logout", headers=client.csrf_header())
    assert r.status_code == 200
    assert r.json()["detail"] == "已登出"
    assert len(revoked) == 1, "logout 应吊销本次登录的 family（复用 US-008 逻辑）"
    assert SESSION_COOKIE not in client.client.cookies
    assert CSRF_COOKIE not in client.client.cookies
    # Set-Cookie 清除指令：Max-Age=0
    cleared = _set_cookie_map(r)
    assert cleared[SESSION_COOKIE]["flags"].get("max-age") == "0"
    assert cleared[CSRF_COOKIE]["flags"].get("max-age") == "0"
    client.close()


def test_logout_legacy_token_without_family(monkeypatch):
    # 旧客户端令牌无 fid：仍成功登出并清 cookie，不做全账号吊销
    from app.auth.tokens import create_access_token

    client = _login_client(monkeypatch)
    client.login()
    legacy = create_access_token(uuid.uuid4(), "alice")
    headers = dict(client.csrf_header())
    headers["Authorization"] = f"Bearer {legacy}"
    r = client.client.post("/auth/logout", headers=headers)
    assert r.status_code == 200
    assert SESSION_COOKIE not in client.client.cookies
    client.close()


def test_logout_without_token_returns_401():
    app.dependency_overrides[get_db] = lambda: FakeSession(user=None)
    c = TestClient(app)
    assert c.post("/auth/logout").status_code == 401
    c.close()
    app.dependency_overrides.clear()