"""用户目录契约（/users、/users/me）。

背景：/users 之前没有在 main.py 注册，客户端拿不到同事名单，
无法把 owner_id 渲染成“谁的名字 / 谁的身份色”。
这里锁定：必须注册、必须鉴权、且绝不外泄敏感字段。
"""
import uuid

import pytest

pytest.importorskip("httpx", reason="需要 httpx（FastAPI TestClient 依赖）")

from fastapi.testclient import TestClient  # noqa: E402

from app.auth.deps import get_current_user  # noqa: E402
from app.db.session import get_db  # noqa: E402
from app.main import app  # noqa: E402


class FakeUser:
    def __init__(self):
        self.id = uuid.uuid4()
        self.username = "alice"
        self.display_name = "爱丽丝"
        self.email = "alice@example.com"
        self.timezone = "Asia/Shanghai"
        self.color = "#FC5000"
        self.password_hash = "secret-hash-must-not-leak"


class FakeScalars:
    def __init__(self, items):
        self._items = items

    def all(self):
        return self._items


class FakeSession:
    """任何 select 都返回预置的同事列表；commit 为空实现。"""

    def __init__(self, items):
        self._items = items
        self.commits = 0

    async def execute(self, *args, **kwargs):
        class R:
            def scalars(_self):
                return FakeScalars(self._items)

        return R()

    async def commit(self):
        self.commits += 1


@pytest.fixture()
def me_user():
    return FakeUser()


@pytest.fixture()
def colleagues(me_user):
    other = FakeUser()
    other.id = uuid.uuid4()
    other.username = "bob"
    other.display_name = "鲍勃"
    other.color = "#524AE9"
    return [me_user, other]


@pytest.fixture()
def client_with_db(colleagues):
    session = FakeSession(colleagues)
    app.dependency_overrides[get_db] = lambda: session
    yield TestClient(app), session
    app.dependency_overrides.clear()


@pytest.fixture()
def auth_client(client_with_db, me_user):
    app.dependency_overrides[get_current_user] = lambda: me_user
    return client_with_db[0]


# ---------- 路由必须已注册 ----------
def test_users_route_is_registered(auth_client):
    """回归：之前缺 include_router，这里会直接 404。"""
    r = auth_client.get("/users")
    assert r.status_code == 200, "GET /users 必须已注册（不得 404）"


def test_list_users_requires_auth(client_with_db):
    """未登录不得返回任何用户目录。"""
    r = client_with_db[0].get("/users")
    assert r.status_code in (401, 403)
    assert r.json() != []


def test_list_users_shape_and_no_secrets(auth_client):
    body = auth_client.get("/users").json()
    assert len(body) == 2
    for row in body:
        assert set(row.keys()) == {"id", "username", "display_name", "color"}
        assert "password_hash" not in row
        assert "email" not in row  # 邮箱不属于公开目录字段


def test_me_returns_own_profile(auth_client, me_user):
    body = auth_client.get("/users/me").json()
    assert body["id"] == str(me_user.id)
    assert body["display_name"] == "爱丽丝"
    assert body["color"] == "#FC5000"
    assert body["email"] == "alice@example.com"


def test_update_me_persists_identity_color(auth_client, me_user):
    body = auth_client.put("/users/me", json={"color": "#F5F28E"}).json()
    assert body["color"] == "#F5F28E"
    assert me_user.color == "#F5F28E"


def test_update_me_rejects_blank_display_name(auth_client, me_user):
    r = auth_client.put("/users/me", json={"display_name": "   "})
    assert r.status_code == 422


def test_update_me_ignores_non_whitelisted_fields(auth_client, me_user):
    """越权字段（id / password_hash）必须被忽略，不得被写入。"""
    victim_color = me_user.color
    r = auth_client.put(
        "/users/me",
        json={"id": str(uuid.uuid4()), "password_hash": "pwned", "color": "#2E2A2B"},
    )
    assert r.status_code == 200
    assert me_user.password_hash == "secret-hash-must-not-leak"
    assert me_user.color == "#2E2A2B"
    assert r.json()["id"] == str(me_user.id)
    assert victim_color != me_user.color
