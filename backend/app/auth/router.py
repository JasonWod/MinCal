"""认证路由。

变更：
  * 删除无效的 get_current_user 占位函数（F-16），统一使用 app.auth.deps
  * /auth/me 改为请求头鉴权
  * /auth/refresh 由查询参数改为 JSON 请求体，避免长期令牌落入访问日志
  * US-001：登录失败计数锁定（A07）+ 限速（A09）+ 统一错误文案（A05）
  * US-008：refresh 族轮换与重用检测、logout-all、审计写入（A02/A05/A08）
"""
import logging
import uuid as uuid_lib
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import lifecycle
from app.auth.audit import log_audit_event
from app.auth.deps import get_current_user
from app.auth.tokens import (
    create_access_token,
    create_refresh_token,
    decode_token,
    extract_salt,
    hash_password,
    hash_refresh_token,
    verify_password,
)
from app.auth.password_policy import RATE_LIMIT_MESSAGE, login_guard
from app.auth.schemas import LoginRequest, RefreshRequest, TokenPair, UserCreate, UserOut
from app.db.models import User
from app.db.session import get_db

router = APIRouter(tags=["auth"])
logger = logging.getLogger("mincal.auth")

# 统一错误文案：不区分“用户不存在”与“密码错误”，避免泄露账号是否存在（A05）
INVALID_CREDENTIALS_MESSAGE = "用户名或密码错误"


def _client_ip(request: Request) -> str:
    """A09：仅信任对端地址，不解析 X-Forwarded-For。"""
    return request.client.host if request.client else "unknown"


def _as_utc(dt: datetime) -> datetime:
    """无时区的过期时间按 UTC 处理，避免比较报错。"""
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


@router.post("/register", response_model=UserOut, status_code=201)
async def register(data: UserCreate, db: AsyncSession = Depends(get_db)):
    existing = await db.execute(select(User).where(User.username == data.username))
    if existing.scalar_one_or_none():
        raise HTTPException(409, "用户名已存在")

    password_hash = hash_password(data.password)
    user = User(
        username=data.username,
        password_hash=password_hash,
        salt=extract_salt(password_hash),
        display_name=data.display_name,
        email=data.email,
        timezone=data.timezone,
    )
    db.add(user)
    try:
        await db.commit()
    except IntegrityError:
        # username 数据库级 UNIQUE 兜底：并发重复注册同样返回 409
        await db.rollback()
        raise HTTPException(409, "用户名已存在")
    await db.refresh(user)
    return UserOut(
        id=str(user.id),
        username=user.username,
        display_name=user.display_name,
        email=user.email,
        timezone=user.timezone,
        color=user.color,
    )


@router.post("/login", response_model=TokenPair)
async def login(data: LoginRequest, request: Request, db: AsyncSession = Depends(get_db)):
    # A07/A09：锁定与限速均按 username 计数。
    # 仅信任对端 IP（request.client），不解析 X-Forwarded-For，防止伪造头绕过限速。
    ip = request.client.host if request.client else "unknown"
    verdict = login_guard.check(data.username)
    if verdict == "locked":
        logger.warning("login blocked (locked) ip=%s username=%s", ip, data.username)
        raise HTTPException(429, RATE_LIMIT_MESSAGE)
    if verdict == "rate_limited":
        logger.warning("login blocked (rate limit) ip=%s username=%s", ip, data.username)
        raise HTTPException(429, RATE_LIMIT_MESSAGE)

    result = await db.execute(select(User).where(User.username == data.username))
    user = result.scalar_one_or_none()
    # 统一错误信息，不区分“用户不存在/密码错误”
    if not user or not verify_password(data.password, user.password_hash):
        login_guard.record_failure(data.username)
        logger.warning("login failed ip=%s username=%s", ip, data.username)
        # 审计 detail 只记“凭据无效”，绝不回显密码（A08）
        await log_audit_event(db, "login_failure", data.username, ip, detail="invalid credentials")
        raise HTTPException(401, INVALID_CREDENTIALS_MESSAGE)

    login_guard.record_success(data.username)
    tv = getattr(user, "token_version", None) or 1
    # US-008：每次登录开启新的 refresh family，入库只存 HMAC 摘要
    family_id = uuid_lib.uuid4()
    refresh_jwt = create_refresh_token(user.id, tv, family_id=str(family_id))
    await lifecycle.store_token(db, user.id, family_id, refresh_jwt)
    await log_audit_event(db, "login_success", data.username, ip, detail=f"family={family_id}")
    return TokenPair(
        access_token=create_access_token(user.id, user.username, tv),
        refresh_token=refresh_jwt,
    )


@router.post("/logout")
async def logout(request: Request, db: AsyncSession = Depends(get_db)):
    """退出登录：JWT 无状态，服务端不保存会话；客户端丢弃令牌即可。

    此处仅校验令牌格式合法，防止前端拿着畸形令牌误报成功；写入审计日志。
    需要全端失效时请调用 /auth/logout-all（token_version 自增）。
    """
    auth = request.headers.get("authorization", "")
    if not auth.lower().startswith("bearer "):
        raise HTTPException(401, "未登录")
    payload = decode_token(auth[7:].strip())
    if not payload or payload.get("type") != "access":
        raise HTTPException(401, "无效令牌")
    username = str(payload.get("username") or payload.get("user_id") or "")
    await log_audit_event(db, "logout", username, _client_ip(request))
    return {"detail": "已登出"}


@router.post("/logout-all")
async def logout_all(
    request: Request,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """US-008：登出所有设备——token_version 递增，所有旧 JWT 立即失效。"""
    user.token_version = (getattr(user, "token_version", None) or 1) + 1
    await db.commit()
    await lifecycle.revoke_user_tokens(db, user.id)
    await log_audit_event(
        db, "token_revoke", user.username, _client_ip(request),
        detail=f"logout-all token_version={user.token_version}",
    )
    return {"detail": "已登出所有设备"}


@router.post("/refresh", response_model=TokenPair)
async def refresh(data: RefreshRequest, request: Request, db: AsyncSession = Depends(get_db)):
    """US-008：refresh 轮换——旧 token 标记 revoked，同 family_id 签发新 token。

    检测到重用已吊销 token 时吊销整个 family（疑似令牌泄漏）。
    """
    ip = _client_ip(request)
    payload = decode_token(data.refresh_token)
    if not payload or payload.get("type") != "refresh":
        raise HTTPException(401, "Invalid refresh token")
    try:
        user_id = uuid_lib.UUID(str(payload.get("sub")))
    except (ValueError, TypeError):
        raise HTTPException(401, "Invalid refresh token")

    user = await lifecycle.load_user(db, user_id)
    if not user:
        raise HTTPException(401, "Invalid refresh token")

    row = await lifecycle.load_token_row(db, hash_refresh_token(data.refresh_token))
    if row is None:
        raise HTTPException(401, "Invalid refresh token")
    if row.revoked_at is not None:
        # 重用已吊销令牌：疑似泄漏，整族吊销（US-008）
        await lifecycle.revoke_family(db, row.family_id)
        logger.warning("refresh token reuse detected, family=%s revoked=%s", row.family_id, ip)
        await log_audit_event(
            db, "token_revoke", user.username, ip, detail=f"reuse detected family={row.family_id}"
        )
        raise HTTPException(401, "Refresh token has been revoked")
    if _as_utc(row.expires_at) <= datetime.now(timezone.utc):
        raise HTTPException(401, "Refresh token expired")
    # 载荷版本落后（改密/logout-all 后签发的旧 token）同样失效
    if str(payload.get("token_version")) != str(getattr(user, "token_version", None) or 1):
        raise HTTPException(401, "Refresh token expired")

    # 轮换：旧 token 标记 revoked，同 family_id 签发新 token
    row.revoked_at = datetime.now(timezone.utc)
    family_id = row.family_id
    tv = getattr(user, "token_version", None) or 1
    new_jwt = create_refresh_token(user.id, tv, family_id=str(family_id))
    await db.commit()
    await lifecycle.store_token(db, user.id, family_id, new_jwt)
    await log_audit_event(db, "token_revoke", user.username, ip, detail=f"rotated family={family_id}")
    return TokenPair(
        access_token=create_access_token(user.id, user.username, tv),
        refresh_token=new_jwt,
    )


@router.get("/me", response_model=UserOut)
async def me(user: User = Depends(get_current_user)):
    return UserOut(
        id=str(user.id),
        username=user.username,
        display_name=user.display_name,
        email=user.email,
        timezone=user.timezone,
        color=user.color,
    )
