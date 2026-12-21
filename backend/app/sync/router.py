"""同步路由：全量同步、离线推送、增量拉取与实时广播。

修复要点：
  * F-03 广播按可见性分级（private 不外发，busy 只发掩码负载）
  * F-04 每个用户支持多台设备同时在线（原实现后连的覆盖先连的）
  * F-05 统一使用 Authorization 头鉴权
  * F-09 单条变更失败不再回滚整批；重复 create 幂等
  * F-14 WebSocket 空闲超时，避免半开连接堆积
"""
import asyncio
import json
import uuid as uuid_lib
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, WebSocket, WebSocketDisconnect
from sqlalchemy import and_, func, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from app.auth.deps import get_current_user, resolve_access_user
from app.auth.jwt import decode_token
from app.auth.schemas import UserOut
from app.authz import (
    InvalidError,
    lww_is_stale,
    mask_event_dict,
    normalize_visibility,
    parse_uuid,
    payload_level,
    validate_time_range,
)
from app.db.init_db import EVENT_VERSIONS, lock_event_writes, next_version
from app.db.models import Event, SyncCursor, User
from app.db.policy import has_shared_events, visible_to
from app.db.session import get_db
from app.users.profile import display_name

router = APIRouter(prefix="/sync", tags=["sync"])

# WebSocket 空闲超时：超过该秒数未收到任何帧即视为断连并回收
WS_IDLE_TIMEOUT = 90

# 每个用户可拥有多个设备连接（F-04）
connected: dict = {}  # user_id(str) -> set[WebSocket]


def register_socket(user_id, ws) -> None:
    key = str(user_id)
    connected.setdefault(key, set()).add(ws)


def unregister_socket(user_id, ws) -> None:
    socks = connected.get(str(user_id))
    if not socks:
        return
    socks.discard(ws)
    if not socks:
        connected.pop(str(user_id), None)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def serialize_event(e: Event) -> dict:
    return {
        "id": str(e.id),
        "owner_id": str(e.owner_id),
        "owner_color": e.owner.color,
        "owner_display_name": display_name(e.owner.username, e.owner.display_name),
        "title": e.title,
        "description": e.description,
        "start_time": e.start_time.isoformat() if e.start_time else None,
        "end_time": e.end_time.isoformat() if e.end_time else None,
        "location": e.location,
        "recurrence": e.recurrence,
        "reminder_min": e.reminder_min,
        "color": e.color,
        "visibility": e.visibility,
        "all_day": e.all_day,
        "created_at": e.created_at.isoformat() if e.created_at else None,
        "updated_at": e.updated_at.isoformat() if e.updated_at else None,
        "version": e.version,
        "deleted": e.deleted,
    }


def _frame(change_type: str, payload: dict, actor: str) -> str:
    return json.dumps(
        {"type": change_type, "event": payload, "actor": actor, "ts": _now()},
        ensure_ascii=False,
        default=str,
    )


async def _send_to_user(user_id, message: str) -> None:
    for ws in list(connected.get(str(user_id), set())):
        try:
            await ws.send_text(message)
        except Exception:
            unregister_socket(user_id, ws)


async def broadcast_profile_change(owner_id, shared: bool) -> None:
    # An invalidation only. Each recipient pulls their own visible names.
    recipients = list(connected) if shared else [str(owner_id)]
    for uid in recipients:
        await _send_to_user(uid, '{"type":"sync_required"}')


async def broadcast_change(event, change_type: str, actor_id: str) -> None:
    """按查看者可见性分级广播（修复 F-03 的明文全量广播）。

    private   -> 只发给所有者（其其它设备需要更新）
    busy      -> 其他用户只收到掩码负载（title="Busy"，无描述/地点/颜色）
    public    -> 全量
    删除事件   -> 负载仅含 id，对所有在线客户端广播以便移除
    """
    if change_type.endswith("deleted"):
        event_id = str(event.id) if hasattr(event, "id") else str(event)
        # 删除事件：仅广播给所有者（其他人无需知道具体哪个事件被删）
        if payload_level(getattr(event, "visibility", None), str(getattr(event, "owner_id", "")), str(actor_id)) == "full":
            message = _frame(change_type, {"id": event_id}, str(actor_id))
            await _send_to_user(str(actor_id), message)
        return

    full = serialize_event(event)
    owner = str(getattr(event, "owner_id", ""))
    visibility = getattr(event, "visibility", None)
    for uid in list(connected.keys()):
        if payload_level(visibility, owner, uid) == "skip":
            continue
        await _send_to_user(uid, _frame(change_type, mask_event_dict(full, uid), str(actor_id)))


def _coerce_dt(value, field: str) -> datetime:
    if isinstance(value, datetime):
        return value
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            raise InvalidError(f"{field} 不是合法时间：{value!r}")
    raise InvalidError(f"{field} 缺失或类型错误：{value!r}")


async def _sync_response(db, user, events, version):
    # Names are profile data. Even a pull with no event changes repairs stale
    # signatures without rewriting events or invalidating offline edits.
    rows = await db.execute(
        select(User.id, User.username, User.display_name, User.color)
        .where(or_(User.id == user.id, has_shared_events(User.id)))
    )
    names, colors = {}, {}
    for uid, username, name, color in rows:
        names[str(uid)] = display_name(username, name)
        colors[str(uid)] = color
    profile = UserOut.from_user(user)
    profile.color = colors.get(profile.id, profile.color)
    profile.display_name = names.get(profile.id, profile.display_name)
    data = []
    for event in events:
        row = serialize_event(event)
        # A tombstone must not disclose the current name of a former sharer.
        row["owner_color"] = colors.get(row["owner_id"])
        row["owner_display_name"] = names.get(row["owner_id"])
        data.append(mask_event_dict(row, user.id))
    return {
        "events": data,
        "version": version,
        "current_user": profile.model_dump(),
        "owner_names": names,
        "owner_colors": colors,
    }


@router.post("/initial")
async def initial_sync(db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """全量同步：返回当前用户可见的所有事件与当前版本号。"""
    # A sequence includes in-flight and rolled-back transactions. Select the
    # committed high-water mark and rows in one statement, even for an empty
    # calendar (e.g. the most recent change is a deletion).
    watermark = select(func.coalesce(func.max(Event.version), 0).label("version")).subquery()
    results = await db.execute(
        select(Event, watermark.c.version)
        .select_from(watermark)
        .outerjoin(Event, and_(Event.deleted.is_(False), visible_to(user.id)))
        .options(joinedload(Event.owner))
        .execution_options(populate_existing=True)
        .order_by(Event.start_time)
    )
    rows = results.all()
    return await _sync_response(db, user, (e for e, _ in rows if e is not None), rows[0][1])


def _title(data: dict) -> str:
    title = data.get("title")
    if not isinstance(title, str) or not title.strip():
        raise InvalidError("标题不能为空")
    return title.strip()


def _create_fields(data: dict) -> dict:
    title = _title(data)
    start = _coerce_dt(data.get("start_time"), "start_time")
    end = _coerce_dt(data.get("end_time"), "end_time")
    validate_time_range(start, end)
    return {
        "title": title,
        "description": data.get("description"),
        "start_time": start,
        "end_time": end,
        "location": data.get("location"),
        "recurrence": data.get("recurrence"),
        "reminder_min": data.get("reminder_min"),
        "color": data.get("color"),
        "visibility": normalize_visibility(data.get("visibility"), default="busy"),
        "all_day": bool(data.get("all_day", False)),
    }


async def _create_batch(db: AsyncSession, user: User, changes: list[dict]):
    """Avoid N round trips under the writer lock. A rejected batch rolls
    back to its savepoint and uses the ordinary per-change path below.
    """
    rows = []
    try:
        for change in changes:
            data = change.get("data") or {}
            rows.append({
                "id": parse_uuid(data["id"]) if data.get("id") else uuid_lib.uuid4(),
                "owner_id": user.id,
                "version": EVENT_VERSIONS.next_value(),
                **_create_fields(data),
            })
        async with db.begin_nested():
            stmt = insert(Event).values(rows).on_conflict_do_nothing(index_elements=[Event.id])
            result = await db.execute(stmt.returning(Event))
            inserted = {event.id: event for event in result.scalars()}
    except (InvalidError, IntegrityError, DataError):
        return None

    results, broadcasts = [], []
    for row in rows:
        event = inserted.pop(row["id"], None)
        if event is None:
            results.append({"id": str(row["id"]), "status": "already_exists"})
        else:
            results.append({"id": str(event.id), "status": "created", "version": event.version})
            broadcasts.append(("event_created", event))
    return results, broadcasts


async def _apply_change(db: AsyncSession, user: User, op: str, data: dict) -> tuple:
    """应用单条变更，返回 (result, broadcast)；broadcast = (change_type, payload_obj) | None。"""
    raw_id = data.get("id")
    event_id = parse_uuid(raw_id, "id") if raw_id else None

    if op == "create":
        if event_id is not None:
            existing = await db.execute(select(Event).where(Event.id == event_id))
            if existing.scalar_one_or_none() is not None:
                # F-09：重复推送同一 create -> 幂等，不再撞主键
                return {"id": str(event_id), "status": "already_exists"}, None
        event = Event(
            id=event_id or uuid_lib.uuid4(),
            owner=user,
            **_create_fields(data),
            version=await next_version(db),
        )
        db.add(event)
        await db.flush()
        return {"id": str(event.id), "status": "created", "version": event.version}, ("event_created", event)

    if op == "update":
        if event_id is None:
            raise InvalidError("update 缺少 id")
        result = await db.execute(
            select(Event).options(joinedload(Event.owner)).where(Event.id == event_id)
            .execution_options(populate_existing=True)
        )
        event = result.scalar_one_or_none()
        if not event or event.deleted:
            return {"id": str(event_id), "status": "not_found"}, None
        if event.owner_id != user.id:
            return {"id": str(event_id), "status": "forbidden"}, None

        if lww_is_stale(data.get("version"), event.version):
            return {"id": str(event_id), "status": "conflict", "server_version": event.version}, None

        new_start = _coerce_dt(data["start_time"], "start_time") if "start_time" in data else event.start_time
        new_end = _coerce_dt(data["end_time"], "end_time") if "end_time" in data else event.end_time
        validate_time_range(new_start, new_end)

        for field in ["description", "location", "recurrence", "color", "all_day", "reminder_min"]:
            if field in data:
                setattr(event, field, data[field])
        if "visibility" in data:
            event.visibility = normalize_visibility(data["visibility"])
        if "title" in data:
            event.title = _title(data)
        event.start_time = new_start
        event.end_time = new_end
        event.version = await next_version(db)
        return {"id": str(event_id), "status": "updated", "version": event.version}, ("event_updated", event)

    if op == "delete":
        if event_id is None:
            raise InvalidError("delete 缺少 id")
        result = await db.execute(
            select(Event).options(joinedload(Event.owner)).where(Event.id == event_id)
            .execution_options(populate_existing=True)
        )
        event = result.scalar_one_or_none()
        if not event:
            return {"id": str(event_id), "status": "not_found"}, None
        if event.owner_id != user.id:
            return {"id": str(event_id), "status": "forbidden"}, None
        if event.deleted:
            return {"id": str(event_id), "status": "already_deleted"}, None
        # Older clients may omit the base version when deleting.
        if "version" in data and lww_is_stale(data["version"], event.version):
            return {"id": str(event_id), "status": "conflict", "server_version": event.version}, None
        event.deleted = True
        event.version = await next_version(db)
        return {"id": str(event_id), "status": "deleted", "version": event.version}, ("event_deleted", event_id)

    raise InvalidError(f"未知操作：{op!r}")


@router.post("/push")
async def push_changes(
    changes: list[dict],
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """客户端离线期间产生的变更批量上行。

    每条变更走独立 SAVEPOINT：单条失败只回滚该条并回报状态，
    不再出现“一条坏数据让整批回滚、离线队列永久卡死”。
    """
    results = []
    pending_broadcasts = []
    if changes:
        await lock_event_writes(db)

    # Bound the number of parameters in the multi-row INSERT.
    if (1 < len(changes) <= 500
            and all(c.get("op") == "create" and isinstance(c.get("data"), dict) for c in changes)
            and db.get_bind().dialect.name == "postgresql"):
        batch = await _create_batch(db, user, changes)
        if batch is not None:
            results, pending_broadcasts = batch
            changes = []

    for change in changes:
        op = (change or {}).get("op", "update")
        data = (change or {}).get("data") or {}
        if not isinstance(data, dict):
            results.append({"id": None, "status": "invalid", "error": "data 必须是对象"})
            continue
        try:
            async with db.begin_nested():
                result, broadcast = await _apply_change(db, user, op, data)
                # B03：先在保存点内 flush，成功退出保存点后才登记回执，
                # 避免 flush 失败时同一条操作既进 results 又进 invalid（一条操作两个结果）。
                await db.flush()
            results.append(result)
            if broadcast is not None:
                pending_broadcasts.append(broadcast)
        except InvalidError as exc:
            results.append({"id": data.get("id"), "status": "invalid", "error": exc.message})
        except (IntegrityError, DataError):
            results.append({"id": data.get("id"), "status": "invalid", "error": "数据库约束冲突"})

    # Materialize the final state once while the write lock is held. The
    # session has expire_on_commit=False. No database connection is needed
    # while awaiting slow sockets, and failed commits emit no notifications.
    notifications = {}
    if connected:
        for change_type, payload in pending_broadcasts:
            key = payload if change_type == "event_deleted" else payload.id
            notifications[key] = (change_type, payload)
        ids = [key for key, (kind, _) in notifications.items() if kind != "event_deleted"]
        if ids:
            rows = await db.execute(
                select(Event).options(joinedload(Event.owner)).where(Event.id.in_(ids))
                .execution_options(populate_existing=True)
            )
            for row in rows.scalars():
                notifications[row.id] = (notifications[row.id][0], row)

    await db.commit()
    for change_type, payload in notifications.values():
        await broadcast_change(payload, change_type, str(user.id))
    return {"results": results}


@router.get("/pull")
async def pull_changes(
    since: int = Query(0, ge=0),
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """增量拉取 version > since 的可见变更（含 tombstone）。"""
    results = await db.execute(
        select(Event)
        .options(joinedload(Event.owner))
        .execution_options(populate_existing=True)
        .where(Event.version > since, visible_to(user.id))
        .order_by(Event.version)
    )
    events = results.scalars().all()

    new_version = events[-1].version if events else since
    response = await _sync_response(db, user, events, new_version)
    if new_version != since:
        # Diagnostic only. A slower device must neither race the first INSERT
        # nor move the per-user high-water mark backwards.
        cursor = insert(SyncCursor).values(user_id=user.id, last_event_ver=new_version)
        await db.execute(cursor.on_conflict_do_update(
            index_elements=[SyncCursor.user_id],
            set_={"last_event_ver": new_version, "last_sync_at": func.now()},
            where=SyncCursor.last_event_ver < new_version,
        ))
        await db.commit()

    return response


@router.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket, token: str = ""):
    # 先验令牌再 accept，避免为非法连接建立 socket（F-14）
    payload = decode_token(token)
    if not payload or payload.get("type") != "access":
        await websocket.close(code=4001)
        return

    try:
        user_id = str(uuid_lib.UUID(str(payload.get("sub"))))
    except (ValueError, TypeError):
        await websocket.close(code=4001)
        return

    await websocket.accept()
    register_socket(user_id, websocket)
    try:
        while True:
            try:
                data = await asyncio.wait_for(websocket.receive_text(), timeout=WS_IDLE_TIMEOUT)
            except asyncio.TimeoutError:
                await websocket.close(code=4002)  # 空闲超时，回收半开连接
                break
            if data == "ping":
                await websocket.send_text("pong")
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        unregister_socket(user_id, websocket)
