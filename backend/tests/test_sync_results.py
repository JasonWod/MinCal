"""B03 回归：批量推送中单条操作只能得到一个结果。

旧实现在保存点内先 append 成功回执再 flush，flush 抛 IntegrityError 后
except 分支又 append 一条 invalid —— 同一条操作出现两个结果。
新实现：保存点成功退出后才登记成功回执；flush 失败只记 invalid。
"""
import pytest

pytest.importorskip("httpx", reason="需要 httpx（FastAPI TestClient 依赖）")

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy.exc import IntegrityError  # noqa: E402

from app.auth.deps import get_current_user  # noqa: E402
from app.db.session import get_db  # noqa: E402
from app.main import app  # noqa: E402
from app.sync import router as sync_router  # noqa: E402


class FakeUser:
    def __init__(self):
        import uuid

        self.id = uuid.uuid4()
        self.username = "tester"
        self.display_name = "Tester"


class FakeNested:
    def __init__(self, session):
        self.session = session

    async def __aenter__(self):
        return None

    async def __aexit__(self, exc_type, exc, tb):
        return False


class FakePushSession:
    """begin_nested/flush 替身；fail_on_ops 指定第几次 flush 抛 IntegrityError。"""

    def __init__(self, fail_on_ops=()):
        self.flush_count = 0
        self.fail_on_ops = set(fail_on_ops)

    def begin_nested(self):
        return FakeNested(self)

    async def execute(self, statement):
        assert str(statement).startswith("LOCK TABLE events")

    async def flush(self):
        self.flush_count += 1
        if self.flush_count in self.fail_on_ops:
            raise IntegrityError("update", None, ValueError("duplicate key"))

    async def commit(self):
        return None

    async def refresh(self, obj):
        return None


@pytest.fixture()
def client():
    yield TestClient(app)
    app.dependency_overrides.clear()


@pytest.fixture()
def logged_in():
    user = FakeUser()
    app.dependency_overrides[get_current_user] = lambda: user
    return user


def _push(client, session, n):
    app.dependency_overrides[get_db] = lambda: session
    changes = [{"op": "update", "data": {"id": f"evt-{i}", "title": f"t{i}"}} for i in range(n)]
    r = client.post("/sync/push", json=changes)
    assert r.status_code == 200
    return r.json()["results"]


def test_three_valid_changes_yield_exactly_three_results(client, logged_in, monkeypatch):
    session = FakePushSession()
    monkeypatch.setattr(
        sync_router, "_apply_change",
        lambda db, user, op, data: _fake_apply(data),
    )
    results = _push(client, session, 3)
    assert len(results) == 3
    assert all(r["status"] == "created" for r in results)


def test_flush_failure_yields_single_invalid_result(client, logged_in, monkeypatch):
    session = FakePushSession(fail_on_ops={2})  # 第二条操作 flush 时失败
    monkeypatch.setattr(
        sync_router, "_apply_change",
        lambda db, user, op, data: _fake_apply(data),
    )
    results = _push(client, session, 3)
    statuses = [r["status"] for r in results]
    assert statuses == ["created", "invalid", "created"]
    # 每条操作恰好一个结果：总数 = 操作数
    assert len(results) == 3


async def _fake_apply(data):
    return {"id": data["id"], "status": "created", "version": 1}, None


def test_mixed_naive_aware_times_rejected(client, logged_in):
    """B06：带偏移与 naive 时间混比不再抛 TypeError（500），而是 422。"""
    payload = {"title": "混合时区", "start_time": "2026-11-01T01:00:00+00:00", "end_time": "2026-11-01T03:00:00"}
    # EventCreate 的 pydantic 会把 naive 串解析为 naive datetime；
    # validate_time_range 应给出 422 而不是 500。
    r = client.post("/events", json=payload)
    assert r.status_code == 422
