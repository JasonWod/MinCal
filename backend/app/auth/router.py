"""认证路由。

变更：
  * 删除无效的 get_current_user 占位函数（F-16），统一使用 app.auth.deps
  * /auth/me 改为请求头鉴权
  * /auth/refresh 由查询参数改为 JSON 请求体，避免长期令牌落入访问日志
  * US-001：登录失败计数锁定（A07）+ 限速（A09）+ 统一错误文案（A05）
"""
import logging
import uuid as uuid_lib

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.deps import get_current_user
from app.auth.tokens import (
    create_access_token,
    create_refresh_token,
    decode_token,
    extract_salt,
    hash_password,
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
        raise HTTPException(401, INVALID_CREDENTIALS_MESSAGE)

    login_guard.record_success(data.username)
    # token_version 先写入 JWT 载荷；校验在后续故事实现
    tv = getattr(user, "token_version", 1)
    return TokenPair(
        access_token=create_access_token(user.id, user.username, tv),
        refresh_token=create_refresh_token(user.id, tv),
    )


@router.post("/logout")
async def logout(request: Request):
    """退出登录：JWT 无状态，服务端不保存会话；客户端丢弃令牌即可。

    此处仅校验令牌格式合法，防止前端拿着畸形令牌误报成功。
    token_version 自增（旧令牌作废）将在后续故事随校验逻辑一并实现。
    """
    auth = request.headers.get("authorization", "")
    if not auth.lower().startswith("bearer "):
        raise HTTPException(401, "未登录")
    payload = decode_token(auth[7:].strip())
    if not payload or payload.get("type") != "access":
        raise HTTPException(401, "无效令牌")
    return {"detail": "已登出"}


@router.post("/refresh", response_model=TokenPair)
async def refresh(data: RefreshRequest, db: AsyncSession = Depends(get_db)):
    payload = decode_token(data.refresh_token)
    if not payload or payload.get("type") != "refresh":
        raise HTTPException(401, "Invalid refresh token")

    try:
        user_id = uuid_lib.UUID(str(payload.get("sub")))
    except (ValueError, TypeError):
        raise HTTPException(401, "Invalid refresh token")

    result = await db.execute(select(User).where(User.id == user_id))
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(401, "User not found")

    tv = getattr(user, "token_version", 1)
    return TokenPair(
        access_token=create_access_token(user.id, user.username, tv),
        refresh_token=create_refresh_token(user.id, tv),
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
