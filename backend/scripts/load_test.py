"""US-014 并发与负载验证脚本（B01+B02）。

三种运行模式（互斥，优先级 --smoke > --base-url > 默认 PG 直连）：
  1) --smoke                    sqlite+aiosqlite 内存库跑通 生成/推送/冲突 最小路径
  2) --base-url URL              对接真实 HTTP 服务（POST /sync/push + PUT /events/{id}?If-Match=）
  3) 默认（两者都不给）           PG 直连：要求环境变量 DATABASE_URL

参数：
  --events N           每个参与者会话推送的事件数（默认 1000）
  --participants M       并发参与者会话数（默认 100），总负载 = events x participants
  --batch-size K         每次 /sync/push 提交的操作条数（默认 100）
  --pg-timeout SEC        PG 探测连接超时秒数（默认 5）
  --token / --username+--password
                       HTTP 模式凭据；只登录一次，令牌被所有并发会话复用
                       （登录接口有 LoginGuard 限速，禁止每会话重复登录）

SKIP 语义（验收标准 3）：
  环境变量 DATABASE_URL 未设置、或 PG 连接失败时，打印 SKIP 与运行指引，
  退出码 0（视为“环境不具备，跳过”而非脚本失败）。

退出码：0 = 成功或 SKIP；1 = 负载/冲突断言失败；2 = 用法错误（缺凭据/参数非法）。

实际运行输出（2026-12-17，Windows cmd，backend\.venv，subprocess 实测退出码）：

  $ load_test.py                        # DATABASE_URL 未设置
  [SKIP] 无法执行真实负载测试：环境变量 DATABASE_URL 未设置
  运行指引：docker compose up -d / set DATABASE_URL=postgresql+asyncpg://... / --base-url ... --token <JWT> / --smoke
  -> 退出码 0

  $ set DATABASE_URL=postgresql+asyncpg://mincal:secret@192.168.2.2:5432/mincal
  $ load_test.py --pg-timeout 3          # PG 不可达
  [SKIP] 无法执行真实负载测试：PostgreSQL 连接失败：TimeoutError:
  -> 退出码 0

  $ load_test.py --smoke --events 3 --participants 2
  == MinCal 冒烟测试（smoke/sqlite，2 参与者 x 3 事件） ==
    冲突用例：会话A(version=7)=updated，会话B(version=6)=conflict
      -> PASS（仅一个成功，另一个收到版本冲突标记）
  elapsed=0.02s throughput=396.9 ops/s
  total_receipts=6 success=6 errors=0 error_rate=0.00%
  status_breakdown={'created': 6}  conflict_case=PASS
  -> 退出码 0

  退出码矩阵：DATABASE_URL 未设置=0（SKIP）；PG 不可达=0（SKIP）；
  HTTP 模式缺凭据=2；--events 0=2；smoke 成功=0。

本机无法实测的限制（诚实记录）：
  - 本机连不上 192.168.2.2:5432 且无 Docker，PG 直连模式与 --base-url
    真实服务模式均未实际跑过，仅完成代码路径走查 + sqlite 冒烟等价验证。
  - Event.rrule_exdate 是 PG 专有 ARRAY 类型、版本号取自 PG 序列
    event_version_seq：sqlite 冒烟模式必须先把列类型换成通用 Uuid/Text、
    并注入内存自增版本号，才能 create_all（见 _patch_models_for_sqlite）。
  - sqlite 内存库使用 StaticPool 单连接，多个“并发会话”实际在同一连接上
    串行执行，只验证版本冲突判定（lww_is_stale）的正确性，
    不代表真实 PG 行级并发与吞吐。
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

SUCCESS_STATUSES = {"created", "already_exists", "updated", "deleted", "already_deleted"}


class Stats:
    """按回执 status 计数；SUCCESS_STATUSES 之外一律计为错误。"""

    def __init__(self):
        self.counts: Counter = Counter()

    def add(self, results):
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
    print("运行指引：")
    print("  1) Docker 启动（项目根目录）：docker compose up -d   # mincal-server，端口 28091")
    print("     或单独准备 PostgreSQL 后设置连接串（环境变量 DATABASE_URL），例如：")
    print("       set DATABASE_URL=postgresql+asyncpg://mincal:<密码>@192.168.2.2:5432/mincal")
    print("       backend\\.venv\\Scripts\\python.exe backend\\scripts\\load_test.py --events 1000 --participants 100")
    print("  2) 或启动后端服务后用 HTTP 模式：")
    print("       backend\\.venv\\Scripts\\python.exe backend\\scripts\\load_test.py --base-url http://127.0.0.1:28091 --token <JWT>")
    print("  3) 无任何数据库环境时，可跑最小冒烟路径：")
    print("       backend\\.venv\\Scripts\\python.exe backend\\scripts\\load_test.py --smoke --events 20 --participants 3")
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
                stats.add(resp["results"])
                if (b + 1) % progress_every == 0 or b + 1 == total_batches:
                    print(f"  [{name}] 进度 {(b + 1) * 100 // total_batches}%（{b + 1}/{total_batches} 批）")

    await asyncio.gather(*(one(n) for n in names))
    return stats


async def _run_conflict_direct(session_factory, username):
    """冲突用例（直连模式）：两会话携带不同 version 并发 update 同一事件。

    会话 A 携带服务器当前版本 v（应 updated），会话 B 携带 v-1（必然陈旧）。
    无论两者交错顺序如何，B 读到的服务端版本只会是 v 或 v+1，
    v-1 恒小于二者，故断言【恰好一个 updated、一个 conflict】是确定性的。
    """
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

    statuses = await asyncio.gather(updater("conflict-A", v), updater("conflict-B", v - 1))
    ok = sorted(statuses) == ["conflict", "updated"]
    print(f"  冲突用例：会话A(version={v})={statuses[0]}，会话B(version={v - 1})={statuses[1]}"
          f" -> {'PASS（仅一个成功，另一个收到版本冲突标记）' if ok else 'FAIL'}")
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


async def _pg_main(args) -> int:
    """PG 直连模式：要求 DATABASE_URL；表结构走应用自带 init_db（幂等）。"""
    from sqlalchemy import text
    from app.db.init_db import init_db
    from app.db.session import AsyncSessionLocal

    print(f"== MinCal 负载测试（pg-direct，{args.participants} 参与者 x {args.events} 事件） ==")
    # init_db 幂等：建表 + 补列迁移 + event_version_seq 序列（与后端启动行为一致）
    await init_db()

    names = await _ensure_participant_users(AsyncSessionLocal, "mincal-load", args.participants)
    t0 = time.perf_counter()
    stats = await _run_load_phase(AsyncSessionLocal, names, args)
    elapsed = time.perf_counter() - t0

    ok = await _run_conflict_direct(AsyncSessionLocal, names[0])

    # 清理：删除本次参与者名下的事件与用户（LIKE 前缀同时清掉历史残留）
    async with AsyncSessionLocal() as db:
        await db.execute(text(
            "DELETE FROM events WHERE owner_id IN "
            "(SELECT id FROM users WHERE username LIKE 'mincal-load-%')"
        ))
        await db.execute(text("DELETE FROM users WHERE username LIKE 'mincal-load-%'"))
        await db.commit()
    print("  已清理测试用户与事件（username LIKE 'mincal-load-%'）")

    _print_summary("pg-direct", args, stats, elapsed, ok)
    return 0 if ok else 1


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
                    stats.add(r.json()["results"])
                if (b + 1) % progress_every == 0 or b + 1 == total_batches:
                    print(f"  [participant-{pid}] 进度 {(b + 1) * 100 // total_batches}%")

        await asyncio.gather(*(one(i) for i in range(args.participants)))
        elapsed = time.perf_counter() - t0

        # 冲突用例：先建一个事件，再两个并发 PUT，If-Match 携带不同版本。
        # PUT 是服务端真乐观锁（if_match_conflicts -> 409）；版本不同 => 恰好一个 200 一个 409。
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

        async def put(ver):
            rr = await client.put(
                f"/events/{probe_id}", json={"title": f"probe-{ver}"},
                params={"If-Match": str(ver)},
            )
            return rr.status_code

        codes = await asyncio.gather(put(v), put(v - 1))
        ok = sorted(codes) == [200, 409]
        print(f"  冲突用例：会话A(If-Match={v})={codes[0]}，会话B(If-Match={v - 1})={codes[1]}"
              f" -> {'PASS' if ok else 'FAIL（期望恰好一个 200 与一个 409）'}")

    _print_summary("http", args, stats, elapsed, ok)
    return 0 if ok else 1


def _simulated_smoke(args) -> int:
    """aiosqlite 不可用时的降级：纯内存版本号模拟（不触数据库，明确标注）。"""
    from app.authz import lww_is_stale

    print("[LIMIT] aiosqlite/SQLite 不可用，降级为纯内存版本号模拟（不触数据库，仅验证版本判定语义）")
    counter = itertools.count(1)
    stats = Stats()
    t0 = time.perf_counter()
    for _ in range(args.participants * args.events):
        next(counter)
        stats.counts["created"] += 1
    elapsed = time.perf_counter() - t0

    v = next(counter)
    a_ok = not lww_is_stale(v, v)
    b_conflict = lww_is_stale(v - 1, v)
    ok = a_ok and b_conflict
    print(f"  冲突用例（模拟）：会话A(version={v})={'updated' if a_ok else 'stale'}，"
          f"会话B(version={v - 1})={'conflict' if b_conflict else 'updated'} -> {'PASS' if ok else 'FAIL'}")
    _print_summary("smoke-simulated", args, stats, elapsed, ok)
    return 0 if ok else 1


async def _smoke_main(args) -> int:
    """冒烟模式：sqlite+aiosqlite 内存库跑通 生成/推送/冲突 最小路径。"""
    try:
        import aiosqlite  # noqa: F401
    except ImportError:
        return _simulated_smoke(args)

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
    except Exception as exc:  # noqa: BLE001 - 建表失败即降级，不静默吞掉
        print(f"[LIMIT] sqlite 建表失败（{type(exc).__name__}: {exc}），降级为内存模拟")
        await engine.dispose()
        return _simulated_smoke(args)

    # 内存自增版本号替代 PG 序列 event_version_seq（仅本进程内生效）
    counter = itertools.count(1)

    async def fake_next_version():
        return next(counter)

    real_next = sync_router.next_version
    sync_router.next_version = fake_next_version

    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        print(f"== MinCal 冒烟测试（smoke/sqlite，{args.participants} 参与者 x {args.events} 事件） ==")
        names = await _ensure_participant_users(session_factory, "smoke", args.participants)
        t0 = time.perf_counter()
        stats = await _run_load_phase(session_factory, names, args)
        elapsed = time.perf_counter() - t0
        ok = await _run_conflict_direct(session_factory, names[0])
    finally:
        sync_router.next_version = real_next
        await engine.dispose()

    _print_summary("smoke/sqlite", args, stats, elapsed, ok)
    return 0 if ok else 1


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
    url = os.environ.get("DATABASE_URL")
    if not url:
        return _print_skip("环境变量 DATABASE_URL 未设置")
    reachable, err = asyncio.run(_pg_probe(url, args.pg_timeout))
    if not reachable:
        return _print_skip(f"PostgreSQL 连接失败：{err}")
    return asyncio.run(_pg_main(args))


if __name__ == "__main__":
    sys.exit(main())