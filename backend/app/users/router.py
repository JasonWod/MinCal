"""用户目录：供客户端解析“这条日程属于谁”（姓名 + 身份色）。

之前该路由虽然存在但没有在 main.py 注册，客户端 GET /users 一律 404，
因此前端拿不到同事名单，无法把 owner_id 还原成“谁的颜色、谁的名字”，
表现为“日程写进去之后，别人看不出是谁的”。

鉴权统一复用 app.auth.deps.get_current_user，不再在此重复实现令牌校验。
"""
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.deps import get_current_user
from app.db.models import User
from app.db.session import get_db

router = APIRouter(prefix="/users", tags=["users"])

# PUT /users/me 允许自我修改的字段（白名单，避免越权改到 id / 密码等）
SELF_EDITABLE_FIELDS: tuple = ("display_name", "email", "timezone", "color")


def public_dict(u: User) -> dict:
    """对外可见的用户视图（不含 password_hash 等敏感列）。"""
    return {
        "id": str(u.id),
        "username": u.username,
        "display_name": u.display_name,
        "color": u.color,
    }


def self_dict(u: User) -> dict:
    """本人可见的用户视图。"""
    return {
        "id": str(u.id),
        "username": u.username,
        "display_name": u.display_name,
        "email": u.email,
        "timezone": u.timezone,
        "color": u.color,
    }


@router.get("/me")
async def me(user: User = Depends(get_current_user)):
    return self_dict(user)


@router.put("/me")
async def update_me(
    data: dict,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    for field in SELF_EDITABLE_FIELDS:
        if field in data:
            value = data[field]
            if field == "display_name" and not str(value or "").strip():
                raise HTTPException(422, "display_name 不能为空")
            setattr(user, field, value)
    await db.commit()
    return self_dict(user)


@router.get("")
async def list_users(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """全员目录（日历叠加层 / 团队图例用）。

    只暴露 public_dict 中的字段；身份色来自用户自己的设置，客户端据此
    把 owner_id 渲染成“这个人的颜色”。
    """
    result = await db.execute(select(User).order_by(User.display_name))
    users = result.scalars().all()
    return [public_dict(u) for u in users]
