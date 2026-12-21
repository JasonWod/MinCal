"""US-014 concurrency and load checks. Run only against disposable test data.

PostgreSQL: set MINCAL_TEST_DATABASE_URL (postgresql+asyncpg); each run owns
a fresh schema. --base-url targets a disposable HTTP instance and leaves test
events there. --smoke uses SQLite in memory and checks sequential behavior
only. See tests/test_event_concurrency.py for controlled PostgreSQL ordering.

Exit 0 = pass or explicit SKIP, 1 = failed assertion, 2 = incorrect arguments.
"""
from __future__ import annotations

import argparse
import asyncio
import itertools
import os
import sys
import time
import uuid
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

# 让脚本可以 import backend 包（脚本位于 backend/scripts/ 下）
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

SUCCESS_STATUSES = {"created"}


class Stats:
    """按回执 status 计数；SUCCESS_STATUSES 之外一律计为错误。"""

    def __init__(self):
        self.counts: Counter = Counter()

    def add(self, results, chunk):
        if [r.get("id") for r in results] != [c["data"]["id"] for c in chunk]:
            self.counts["receipt_mismatch"] += len(chunk)
            return
        for r in results:
            self.counts[r.get("status", "unknown")] += 1

    @property
    def total(self) -> int:
        return sum(self.counts.values())

    @property
    def errors(self) -> int:
        return sum(v for k, v in self.counts.items() if k not in SUCCESS_STATUSES)


def _print_skip(reason: str) -> int:
    print("[SKIP] 无法执行真实负载测试：" + reason)
    print("请将 MINCAL_TEST_DATABASE_URL 指向独立临时 PostgreSQL 测试库，或使用 --smoke。")
    return 0


async def _pg_probe(url: str, timeout: float):
    """探测 PG 可达性：新建一次性 engine 执行 SELECT 1，不动应用代码。"""
    from sqlalchemy import text
    from sqlalchemy.ext.asyncio import create_async_engine

    engine = create_async_engine(url, connect_args={"timeout": max(1, int(timeout))})

    async def _probe():
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))

    try:
        await asyncio.wait_for(_probe(), timeout=timeout + 5)
        return True, None
    except Exception as exc:  # noqa: BLE001 - 任何连接错误都算不可达
        return False, f"{type(exc).__name__}: {exc}"
    finally:
        await engine.dispose()


def _patch_models_for_sqlite():
    """把 PG 专有列类型换成通用类型，使 Base.metadata 能在 SQLite 建表。

    只改进程内的 Column.type 对象（测试进程私有），不修改应用代码文件。
    postgresql.UUID 是 sqlalchemy.Uuid 的子类，替换为 native_uuid=False 的
    通用 Uuid（CHAR(32) 存储）；postgresql.ARRAY 替换为 Text。
    """
    from sqlalchemy import Text, Uuid
    from sqlalchemy.dialects.postgresql import ARRAY as PGARRAY, UUID as PGUUID
    from app.db.models import Base

    for table in Base.metadata.tables.values():
        for col in table.columns:
            if isinstance(col.type, PGUUID):
                col.type = Uuid(native_uuid=False)
            elif isinstance(col.type, PGARRAY):
                col.type = Text()
    return Base


async def _ensure_participant_users(session_factory, prefix: str, count: int):
    """为每个参与者会话建一行 User（sync push 需要 owner 外键）。"""
    from app.db.models import User

    names = []
    async with session_factory() as db:
        for i in range(count):
            name = f"{prefix}-{i}-{uuid.uuid4().hex[:8]}"
            db.add(User(username=name, password_hash="!mincal-loadtest", display_name=name))
            names.append(name)
        await db.commit()
    return names


async def _run_load_phase(session_factory, names, args):
    """负载阶段：每个参与者独立会话，按批调用 sync.router.push_changes。"""
    from sqlalchemy import select
    from app.db.models import User
    from app.sync.router import push_changes

    stats = Stats()
    base = datetime.now(timezone.utc)
    total_batches = (args.events + args.batch_size - 1) // args.batch_size
    progress_every = max(1, total_batches // 10)

    async def one(name):
        async with session_factory() as db:
            user = (await db.execute(select(User).where(User.username == name))).scalar_one()
            for b in range(total_batches):
                chunk = []
                for j in range(b * args.batch_size, min((b + 1) * args.batch_size, args.events)):
                    start = base + timedelta(hours=j)
                    chunk.append({"op": "create", "data": {
                        "id": str(uuid.uuid4()),
                        "title": f"{name}-{j}",
                        "start_time": start.isoformat(),
                        "end_time": (start + timedelta(hours=1)).isoformat(),
                        "visibility": "busy",
                    }})
                resp = await push_changes(chunk, db, user)
                stats.add(resp["results"], chunk)
                if (b + 1) % progress_every == 0 or b + 1 == total_batches:
                    print(f"  [{name}] 进度 {(b + 1) * 100 // total_batches}%（{b + 1}/{total_batches} 批）")

    if args.smoke:
        for name in names:
            await one(name)
    else:
        await asyncio.gather(*(one(n) for n in names))
    return stats


async def _run_conflict_direct(session_factory, username, *, smoke=False):
    """Two writers start from the same known version and submit different titles."""
    from sqlalchemy import select
    from app.db.models import User, Event
    from app.sync.router import push_changes

    eid = str(uuid.uuid4())
    start = datetime.now(timezone.utc)
    async with session_factory() as db:
        user = (await db.execute(select(User).where(User.username == username))).scalar_one()
        resp = await push_changes([{"op": "create", "data": {
            "id": eid,
            "title": "conflict-probe",
            "start_time": start.isoformat(),
            "end_time": (start + timedelta(hours=1)).isoformat(),
        }}], db, user)
        if resp["results"][0]["status"] != "created":
            raise RuntimeError(f"冲突用例前置创建失败：{resp['results']}")

    async with session_factory() as db:
        ev = (await db.execute(select(Event).where(Event.id == uuid.UUID(eid)))).scalar_one()
        v = ev.version

    async def updater(tag, ver):
        async with session_factory() as db:
            user = (await db.execute(select(User).where(User.username == username))).scalar_one()
            resp = await push_changes(
                [{"op": "update", "data": {"id": eid, "title": tag, "version": ver}}], db, user
            )
            return resp["results"][0]["status"]

    titles = ["conflict-A", "conflict-B"]
    if smoke:
        statuses = [await updater(tag, v) for tag in titles]
    else:
        statuses = await asyncio.gather(*(updater(tag, v) for tag in titles))
    ok = sorted(statuses) == ["conflict", "updated"]
    async with session_factory() as db:
        final = await db.get(Event, uuid.UUID(eid))
        ok = ok and final.version > v and final.title == titles[statuses.index("updated")]
    print(f"  相同基线 v={v}：{statuses} -> {'PASS' if ok else 'FAIL'}")
    return ok


def _print_summary(mode: str, args, stats: Stats, elapsed: float, conflict_ok: bool):
    total = stats.total
    success = sum(v for k, v in stats.counts.items() if k in SUCCESS_STATUSES)
    errors = total - success
    rate = (errors / total * 100) if total else 0.0
    throughput = (total / elapsed) if elapsed > 0 else float("inf")
    print()
    print(f"== 汇总（mode={mode}） ==")
    print(f"participants={args.participants} events_per_participant={args.events} batch_size={args.batch_size}")
    print(f"elapsed={elapsed:.2f}s throughput={throughput:.1f} ops/s")
    print(f"total_receipts={total} success={success} errors={errors} error_rate={rate:.2f}%")
    print(f"status_breakdown={dict(stats.counts)}")
    print(f"conflict_case={'PASS' if conflict_ok else 'FAIL'}")


def _passed(args, stats, conflict_ok):
    return conflict_ok and stats.errors == 0 and stats.total == args.participants * args.events


async def _pg_main(args, url) -> int:
    from sqlalchemy import func, select
    from app.db.models import Event
    from scripts.isolated_db import isolated_database

    print(f"== MinCal 负载测试（pg-direct，{args.participants} 参与者 x {args.events} 事件） ==")
    async with isolated_database(url) as sessions:
        names = await _ensure_participant_users(sessions, "mincal-load", args.participants)
        t0 = time.perf_counter()
        stats = await _run_load_phase(sessions, names, args)
        elapsed = time.perf_counter() - t0
        async with sessions() as db:
            count, distinct_versions = (await db.execute(select(
                func.count(Event.id), func.count(func.distinct(Event.version))
            ))).one()
        print(f"  实际写入 {count} 条，独立版本号 {distinct_versions} 个")
        persisted = count == distinct_versions == args.participants * args.events
        ok = await _run_conflict_direct(sessions, names[0])
        _print_summary("pg-direct", args, stats, elapsed, ok)
        return 0 if persisted and _passed(args, stats, ok) else 1


async def _http_main(args) -> int:
    """HTTP 模式：对接真实服务；只登录一次，令牌复用。"""
    import httpx

    token = args.token
    if not token:
        if not (args.username and args.password):
            print("[ERROR] HTTP 模式需要 --token，或 --username/--password（将登录一次换取令牌）")
            return 2
        base = args.base_url.rstrip("/")
        async with httpx.AsyncClient(base_url=base, timeout=15) as c:
            r = await c.post("/auth/login", json={"username": args.username, "password": args.password})
        if r.status_code != 200:
            print(f"[ERROR] 登录失败 HTTP {r.status_code}: {r.text[:200]}")
            return 2
        token = r.json()["access_token"]
        print(f"  已登录（用户 {args.username}），令牌将被 {args.participants} 个并发会话复用")

    print(f"== MinCal 负载测试（http，base_url={args.base_url}） ==")
    stats = Stats()
    async with httpx.AsyncClient(
        base_url=args.base_url.rstrip("/"), timeout=30,
        headers={"Authorization": f"Bearer {token}"},
    ) as client:
        t0 = time.perf_counter()
        base = datetime.now(timezone.utc)
        total_batches = (args.events + args.batch_size - 1) // args.batch_size
        progress_every = max(1, total_batches // 10)

        async def one(pid):
            for b in range(total_batches):
                chunk = []
                for j in range(b * args.batch_size, min((b + 1) * args.batch_size, args.events)):
                    start = base + timedelta(hours=j)
                    chunk.append({"op": "create", "data": {
                        "id": str(uuid.uuid4()),
                        "title": f"http-p{pid}-{j}",
                        "start_time": start.isoformat(),
                        "end_time": (start + timedelta(hours=1)).isoformat(),
                        "visibility": "busy",
                    }})
                r = await client.post("/sync/push", json=chunk)
                if r.status_code != 200:
                    stats.counts[f"http_{r.status_code}"] += len(chunk)
                else:
                    stats.add(r.json()["results"], chunk)
                if (b + 1) % progress_every == 0 or b + 1 == total_batches:
                    print(f"  [participant-{pid}] 进度 {(b + 1) * 100 // total_batches}%")

        await asyncio.gather(*(one(i) for i in range(args.participants)))
        elapsed = time.perf_counter() - t0

        # Both devices edit the same previously observed version.
        probe_id = str(uuid.uuid4())
        start = datetime.now(timezone.utc)
        r = await client.post("/sync/push", json=[{"op": "create", "data": {
            "id": probe_id, "title": "http-conflict-probe",
            "start_time": start.isoformat(),
            "end_time": (start + timedelta(hours=1)).isoformat(),
        }}])
        receipt = r.json()["results"][0]
        if receipt.get("status") != "created":
            print(f"[ERROR] 冲突用例前置创建失败：HTTP {r.status_code} {receipt}")
            return 2
        v = int(receipt.get("version") or 1)

        async def put(tag):
            rr = await client.put(
                f"/events/{probe_id}", json={"title": f"probe-{tag}"},
                params={"If-Match": str(v)},
            )
            return rr.status_code

        codes = await asyncio.gather(put("A"), put("B"))
        ok = sorted(codes) == [200, 409]
        print(f"  冲突用例：会话A(If-Match={v})={codes[0]}，会话B(If-Match={v})={codes[1]}"
              f" -> {'PASS' if ok else 'FAIL（期望恰好一个 200 与一个 409）'}")

    _print_summary("http", args, stats, elapsed, ok)
    return 0 if _passed(args, stats, ok) else 1


async def _smoke_main(args) -> int:
    """冒烟模式：sqlite+aiosqlite 内存库跑通 生成/推送/冲突 最小路径。"""
    try:
        import aiosqlite  # noqa: F401
    except ImportError:
        return _print_skip("SQLite 冒烟需要 aiosqlite")

    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from sqlalchemy.pool import StaticPool
    from app.db.models import User
    from app.db.models import Base
    import app.sync.router as sync_router

    _patch_models_for_sqlite()
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
    except Exception:
        await engine.dispose()
        raise

    # 内存自增版本号替代 PG 序列 event_version_seq（仅本进程内生效）
    counter = itertools.count(1)

    async def fake_next_version(db):
        return next(counter)

    async def fake_lock(db):
        pass

    real_lock = sync_router.lock_event_writes
    sync_router.lock_event_writes = fake_lock
    real_next = sync_router.next_version
    sync_router.next_version = fake_next_version

    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        print(f"== MinCal 冒烟测试（smoke/sqlite，{args.participants} 参与者 x {args.events} 事件） ==")
        names = await _ensure_participant_users(session_factory, "smoke", args.participants)
        t0 = time.perf_counter()
        stats = await _run_load_phase(session_factory, names, args)
        elapsed = time.perf_counter() - t0
        ok = await _run_conflict_direct(session_factory, names[0], smoke=True)
    finally:
        sync_router.next_version = real_next
        sync_router.lock_event_writes = real_lock
        await engine.dispose()

    _print_summary("smoke/sqlite", args, stats, elapsed, ok)
    return 0 if _passed(args, stats, ok) else 1


def _parse_args(argv=None):
    p = argparse.ArgumentParser(
        description="MinCal US-014 并发与负载验证（默认 PG 直连；--smoke 走 sqlite 内存库；--base-url 对接真实服务）",
    )
    p.add_argument("--events", type=int, default=1000, help="每个参与者会话推送的事件数（默认 1000）")
    p.add_argument("--participants", type=int, default=100, help="并发参与者会话数（默认 100）")
    p.add_argument("--batch-size", type=int, default=100, dest="batch_size", help="每批推送条数（默认 100）")
    p.add_argument("--base-url", default=None, dest="base_url", help="真实服务地址，如 http://127.0.0.1:28091")
    p.add_argument("--token", default=None, help="HTTP 模式 Bearer 令牌")
    p.add_argument("--username", default=None, help="HTTP 模式登录用户名（与 --password 搭配）")
    p.add_argument("--password", default=None, help="HTTP 模式登录密码")
    p.add_argument("--smoke", action="store_true", help="sqlite+aiosqlite 内存库最小路径")
    p.add_argument("--pg-timeout", type=float, default=5.0, dest="pg_timeout", help="PG 探测超时秒数（默认 5）")
    args = p.parse_args(argv)
    if args.events < 1 or args.participants < 1 or args.batch_size < 1:
        print("[ERROR] --events/--participants/--batch-size 均须 >= 1")
        return None
    return args


def main(argv=None) -> int:
    args = _parse_args(argv)
    if args is None:
        return 2
    if args.smoke:
        return asyncio.run(_smoke_main(args))
    if args.base_url:
        return asyncio.run(_http_main(args))
    url = os.environ.get("MINCAL_TEST_DATABASE_URL")
    if not url:
        return _print_skip("环境变量 MINCAL_TEST_DATABASE_URL 未设置")
    reachable, err = asyncio.run(_pg_probe(url, args.pg_timeout))
    if not reachable:
        return _print_skip(f"PostgreSQL 连接失败：{err}")
    return asyncio.run(_pg_main(args, url))


if __name__ == "__main__":
    sys.exit(main())
