"""Profile changes must repair cached signatures without versioning event edits."""

import asyncio
import json
import os
import uuid

import pytest
from fastapi import Depends, FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.auth.deps import get_current_user
from app.auth.router import router as auth_router
from app.db.init_db import repair_local_names
from app.db.models import User
from app.db.session import get_db
from app.events.router import router as events_router
from app.sync.router import register_socket, router as sync_router, unregister_socket
from scripts.isolated_db import isolated_database


URL = os.environ.get("MINCAL_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="requires disposable MINCAL_TEST_DATABASE_URL")


def _account(username, name):
    return User(
        id=uuid.uuid4(), username=username, display_name=name, password_hash="unused",
        email=f"{username}@example.test",
    )


def test_startup_repairs_only_placeholder_profiles():
    async def scenario():
        async with isolated_database(URL) as sessions:
            async with sessions() as db:
                names = ["", " \t　", " 本地用户 ", "本地账号", "本地账户", "我", " 我是阿明 "]
                db.add_all(_account(f"person{i}", name) for i, name in enumerate(names))
                await db.commit()
                await repair_local_names(await db.connection())
                await db.commit()
                stmt = select(User.display_name, User.updated_at).order_by(User.username)
                rows = (await db.execute(stmt)).all()
                assert [row.display_name for row in rows] == [
                    *(f"person{i}" for i in range(6)), " 我是阿明 ",
                ]
                await repair_local_names(await db.connection())
                await db.commit()
                assert (await db.execute(stmt)).all() == rows

    asyncio.run(scenario())


def _create(visibility):
    return {"op": "create", "data": {
        "id": str(uuid.uuid4()), "visibility": visibility,
        "title": "预约", "description": "复诊", "location": "诊室", "color": "#FF0000",
        "reminder_min": 15, "recurrence": "FREQ=WEEKLY",
        "start_time": "2027-01-01T10:00:00Z", "end_time": "2027-01-01T11:00:00Z",
    }}


class Listener:
    def __init__(self):
        self.frames = []

    async def send_text(self, message):
        self.frames.append(json.loads(message))


def _assert_busy(event, expected):
    assert event["title"] == "Busy" and event["owner_display_name"] == expected
    for key in ("description", "location", "color", "recurrence", "reminder_min"):
        assert event[key] is None


def test_profile_change_sync_scope_and_offline_edit():
    async def scenario():
        async with isolated_database(URL) as sessions:
            owner = _account("owner-login", "林洁")
            viewer = _account("viewer-login", "吴宁")
            private = _account("hidden-login", "仅私密")
            former = _account("former-login", "已移除")
            async with sessions() as db:
                db.add_all([owner, viewer, private, former])
                await db.commit()

            app = FastAPI()
            app.include_router(auth_router, prefix="/auth")
            app.include_router(events_router)
            app.include_router(sync_router)

            async def database():
                async with sessions() as db:
                    yield db

            async def current_user(db=Depends(get_db)):
                return await db.get(User, active.id)

            app.dependency_overrides[get_db] = database
            app.dependency_overrides[get_current_user] = current_user
            viewer_socket, owner_socket = Listener(), Listener()
            async with AsyncClient(transport=ASGITransport(app), base_url="http://test") as client:
                async def push(*ops):
                    response = await client.post("/sync/push", json=list(ops))
                    assert response.status_code == 200
                    return response.json()["results"]

                active = former
                old, = await push(_create("public"))
                await push({"op": "delete", "data": {"id": old["id"], "version": old["version"]}})
                active = private
                secret, = await push(_create("private"))
                register_socket(viewer.id, viewer_socket)
                register_socket(owner.id, owner_socket)
                try:
                    await client.patch("/auth/me", json={"display_name": "仍然私密"})
                    assert viewer_socket.frames == [] and owner_socket.frames == []
                    active = owner
                    busy, public, hidden = await push(_create("busy"), _create("public"), _create("private"))
                    assert len(viewer_socket.frames) == 2
                    _assert_busy(viewer_socket.frames[0]["event"], "林洁")
                    assert owner_socket.frames[0]["event"]["description"] == "复诊"
                    active = viewer
                    for item in (hidden, secret):
                        assert (await client.get(f"/events/{item['id']}")).status_code == 404
                    initial = (await client.post("/sync/initial")).json()
                    assert initial["current_user"] == (await client.get("/auth/me")).json()
                    assert initial["owner_names"] == {str(viewer.id): "吴宁", str(owner.id): "林洁"}
                    visible = {row["id"]: row for row in initial["events"]}
                    assert set(visible) == {busy["id"], public["id"]}
                    _assert_busy(visible[busy["id"]], "林洁")
                    assert visible[public["id"]]["title"] == "预约"
                    assert owner.email not in json.dumps(initial)
                    assert owner.username not in json.dumps(initial)
                    delta = (await client.get("/sync/pull", params={"since": 0})).json()
                    assert delta["owner_names"] == initial["owner_names"]
                    removed = next(row for row in delta["events"] if row["id"] == old["id"])
                    assert removed["deleted"] and removed["owner_display_name"] is None

                    active = owner
                    before = (await client.get(f"/events/{busy['id']}")).json()
                    updated = await client.patch("/auth/me", json={"display_name": "  林小洁 "})
                    assert updated.status_code == 200 and updated.json()["display_name"] == "林小洁"
                    assert updated.json() == (await client.get("/auth/me")).json()
                    assert viewer_socket.frames[-1] == owner_socket.frames[-1] == {"type": "sync_required"}
                    await client.patch("/auth/me", json={"display_name": "林小洁"})
                    assert len(viewer_socket.frames) == 3
                    after = (await client.get(f"/events/{busy['id']}")).json()
                    assert after == {**before, "owner_display_name": "林小洁"}

                    changed_color = await client.patch("/auth/me", json={"color": "#10b981"})
                    assert changed_color.json() == {**updated.json(), "color": "#10B981"}
                    assert len(viewer_socket.frames) == 4
                    assert (await client.get(f"/events/{busy['id']}")).json() == {**after, "owner_color": "#10B981"}
                    active = viewer
                    changed = (await client.get("/sync/pull", params={"since": initial["version"]})).json()
                    assert changed["events"] == [] and changed["version"] == initial["version"]
                    assert changed["owner_colors"] == {str(viewer.id): "#4F46E5", str(owner.id): "#10B981"}
                    assert removed["owner_color"] is None
                    assert changed["owner_names"] == {str(viewer.id): "吴宁", str(owner.id): "林小洁"}
                    assert changed["current_user"] == initial["current_user"]
                    _assert_busy((await client.get(f"/events/{busy['id']}")).json(), "林小洁")
                    active = owner
                    result, = await push({"op": "update", "data": {
                        "id": busy["id"], "version": busy["version"], "title": "离线编辑",
                    }})
                    assert result["status"] == "updated"
                    _assert_busy(viewer_socket.frames[-1]["event"], "林小洁")
                    reset = await client.patch("/auth/me", json={"display_name": None})
                    assert reset.json()["display_name"] == owner.username
                finally:
                    unregister_socket(viewer.id, viewer_socket)
                    unregister_socket(owner.id, owner_socket)

    asyncio.run(scenario())
