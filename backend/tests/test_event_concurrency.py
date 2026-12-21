"""B01/B02. Set MINCAL_TEST_DATABASE_URL to a disposable PostgreSQL + asyncpg
database. Neither DATABASE_URL nor the application's global engine is used.
Run from backend with python -m pytest tests/test_event_concurrency.py -q.
"""
import asyncio
import os
import uuid

import pytest
from fastapi import Depends, FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text

from app.auth.deps import get_current_user
from app.db.models import Event, SyncCursor, User
from app.db.session import get_db
from app.events.router import EventUpdate, router as events_router, update_event
from app.sync.router import initial_sync, pull_changes, push_changes
from scripts.isolated_db import isolated_database


URL = os.environ.get("MINCAL_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="requires disposable MINCAL_TEST_DATABASE_URL")


def create(title):
    return {"op": "create", "data": {
        "id": str(uuid.uuid4()), "title": title,
        "start_time": "2027-01-01T10:00:00Z", "end_time": "2027-01-01T11:00:00Z",
    }}


async def prepare(sessions):
    async with sessions() as db:
        user = User(username="tester", display_name="Test", password_hash="unused")
        db.add(user)
        await db.commit()
        return user.id


async def interleave(sessions, user_id, first, second, *, rollback=False):
    """Pause writer A after its flush. Wait until B commits or PG reports it
    blocked by A, then read in a third session. No scheduling sleeps as proof.
    """
    async with sessions() as a, sessions() as b, sessions() as reader:
        user_a, user_b, user_r = [await s.get(User, user_id) for s in (a, b, reader)]
        pid_a = await a.scalar(text("SELECT pg_backend_pid()"))
        pid_b = await b.scalar(text("SELECT pg_backend_pid()"))
        ready, release = asyncio.Event(), asyncio.Event()
        commit = a.commit

        async def pause():
            ready.set()
            await release.wait()
            if rollback:
                raise RuntimeError("injected rollback")
            await commit()

        a.commit = pause
        task_a = asyncio.create_task(push_changes([first], a, user_a))
        try:
            await asyncio.wait_for(ready.wait(), timeout=5)
            task_b = asyncio.create_task(second(b, user_b))

            async def wait_for_contention():
                while not task_b.done():
                    blockers = await reader.scalar(text("SELECT pg_blocking_pids(:pid)"), {"pid": pid_b})
                    if pid_a in blockers:
                        break
                    await asyncio.sleep(0.005)

            await asyncio.wait_for(wait_for_contention(), timeout=5)
            snapshot = await initial_sync(reader, user_r)
            delta = await pull_changes(0, reader, user_r)
        finally:
            release.set()
            if rollback:
                with pytest.raises(RuntimeError, match="injected rollback"):
                    await task_a
                await a.rollback()
                result_a = None
            else:
                result_a = (await task_a)["results"][0]
        return result_a, await task_b, snapshot, delta


@pytest.mark.parametrize("op", ["update", "delete", "rest"])
def test_two_devices_share_one_version(op):
    async def scenario():
        async with isolated_database(URL) as sessions:
            uid = await prepare(sessions)
            async with sessions() as db:
                res = await push_changes([create("original")], db, await db.get(User, uid))
            first = res["results"][0]
            eid, version = first["id"], first["version"]
            change = {"op": "update", "data": {"id": eid, "version": version, "title": "A"}}

            async def competitor(db, user):
                if op == "rest":
                    try:
                        await update_event(eid, EventUpdate(title="B"), db, user, if_match=version)
                    except HTTPException as exc:
                        return exc.status_code
                    return 200
                data = {"id": eid, "version": version, "title": "B"}
                return (await push_changes([{"op": op, "data": data}], db, user))["results"][0]

            a, b, _, _ = await interleave(sessions, uid, change, competitor)
            assert a["status"] == "updated"
            assert b == (409 if op == "rest" else {
                "id": eid, "status": "conflict", "server_version": a["version"],
            })
            async with sessions() as db:
                after = await db.get(Event, uuid.UUID(eid))
                assert (after.title, after.deleted, after.version) == ("A", False, a["version"])

    asyncio.run(scenario())


@pytest.mark.parametrize("rollback", [False, True])
def test_uncommitted_version_cannot_be_skipped(rollback):
    async def scenario():
        async with isolated_database(URL) as sessions:
            uid = await prepare(sessions)
            first, second = create("A"), create("B")

            async def competitor(db, user):
                return (await push_changes([second], db, user))["results"][0]

            a, b, snapshot, delta = await interleave(sessions, uid, first, competitor, rollback=rollback)
            async with sessions() as db:
                user = await db.get(User, uid)
                for previous in (snapshot, delta):
                    after = await pull_changes(previous["version"], db, user)
                    titles = [event["title"] for event in previous["events"] + after["events"]]
                    assert titles == (["B"] if rollback else ["A", "B"])
                    assert after["version"] == b["version"]
                assert snapshot == delta
                assert snapshot["events"] == [] and snapshot["version"] == 0
                if a:
                    assert a["version"] < b["version"]

    asyncio.run(scenario())


def test_rest_and_pull_agree_on_versions_and_tombstones():
    async def scenario():
        async with isolated_database(URL) as sessions:
            uid = await prepare(sessions)
            app = FastAPI()
            app.include_router(events_router)

            async def database():
                async with sessions() as db:
                    yield db

            async def active_user(db=Depends(get_db)):
                return await db.get(User, uid)

            async def pull(since):
                async with sessions() as db:
                    return await pull_changes(since, db, await db.get(User, uid))

            app.dependency_overrides[get_db] = database
            app.dependency_overrides[get_current_user] = active_user
            async with AsyncClient(transport=ASGITransport(app), base_url="http://test") as client:
                response = await client.post("/events", json=create("one")["data"])
                assert response.status_code == 201
                event = response.json()
                path, base = f"/events/{event['id']}", event["version"]

                # Two devices initialize the same diagnostic cursor independently.
                a, b = await asyncio.gather(pull(0), pull(0))
                assert a == b and a["version"] == base
                assert a["events"][0]["title"] == "one"

                response = await client.put(path, json={"title": "two"}, headers={"If-Match": f'"{base}"'})
                assert response.status_code == 200
                updated = response.json()["version"]
                assert updated > base
                assert (await client.delete(path, headers={"If-Match": str(base)})).status_code == 409
                assert (await client.delete(path, params={"If-Match": updated})).status_code == 204

            tombstone = await pull(updated)
            assert tombstone["events"][0]["deleted"] is True
            assert tombstone["events"][0]["id"] == event["id"]
            assert tombstone["version"] > updated
            async with sessions() as db:
                snapshot = await initial_sync(db, await db.get(User, uid))
                assert snapshot["events"] == [] and snapshot["version"] == tombstone["version"]
                assert (await db.get(SyncCursor, uid)).last_event_ver == snapshot["version"]
                assert await pull(snapshot["version"]) == snapshot

    asyncio.run(scenario())


def test_duplicate_create_and_stale_sync_operations():
    async def scenario():
        async with isolated_database(URL) as sessions:
            uid = await prepare(sessions)
            item = create("only once")

            async def competitor(db, user):
                return (await push_changes([item], db, user))["results"][0]

            a, b, _, _ = await interleave(sessions, uid, item, competitor)
            assert (a["status"], b["status"]) == ("created", "already_exists")
            async with sessions() as db:
                user = await db.get(User, uid)
                wrong = {"id": a["id"], "version": a["version"] + 5}
                legacy = {"op": "delete", "data": {"id": a["id"]}}
                results = (await push_changes([
                    {"op": "update", "data": {**wrong, "title": "wrong"}},
                    {"op": "delete", "data": wrong},
                    legacy, legacy,
                ], db, user))["results"]
                assert [r["status"] for r in results] == [
                    "conflict", "conflict", "deleted", "already_deleted",
                ]
                deleted = await db.get(Event, uuid.UUID(a["id"]))
                assert deleted.title == "only once" and deleted.deleted

    asyncio.run(scenario())


def test_batch_create_receipts_and_notifications():
    from app.sync.router import register_socket, unregister_socket
    import json

    class Listener:
        def __init__(self):
            self.frames = []

        async def send_text(self, message):
            self.frames.append(json.loads(message))

    async def scenario():
        async with isolated_database(URL) as sessions:
            uid = await prepare(sessions)
            first, second, invalid = create("first"), create("second"), create(" ")
            listener = Listener()
            register_socket(uid, listener)
            try:
                async with sessions() as db:
                    user = await db.get(User, uid)
                    results = (await push_changes([first, second, first], db, user))["results"]
                    assert [r["status"] for r in results] == ["created", "created", "already_exists"]
                    assert results[0]["version"] < results[1]["version"]
                    assert [m["event"]["title"] for m in listener.frames] == ["first", "second"]
                    assert listener.frames[0]["event"]["owner_display_name"] == "Test"
                    results = (await push_changes([invalid, create("third"), first], db, user))["results"]
                    assert [r["status"] for r in results] == ["invalid", "created", "already_exists"]
                    assert [m["event"]["title"] for m in listener.frames] == ["first", "second", "third"]
                    malformed = [{"op": "create", "data": ["invalid"]}, create(42), create("fourth")]
                    receipts = (await push_changes(malformed, db, user))["results"]
                    assert [r["status"] for r in receipts] == ["invalid", "invalid", "created"]
                    assert listener.frames[-1]["event"]["title"] == "fourth"
            finally:
                unregister_socket(uid, listener)

    asyncio.run(scenario())
