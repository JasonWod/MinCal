"""认证审计日志写入（US-008）。

事件类型：login_success / login_failure / logout / password_change / token_revoke。
detail 中绝不记录密码或令牌明文（A05）。审计写入失败不阻断主流程，只记 error 日志。
"""
import logging

from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import AuthAuditLog

logger = logging.getLogger("mincal.auth")

ALLOWED_EVENTS = ("login_success", "login_failure", "logout", "password_change", "token_revoke")


async def log_audit_event(
    db: AsyncSession, event_type: str, username: str, ip: str, detail: str | None = None
) -> None:
    if event_type not in ALLOWED_EVENTS:
        raise ValueError(f"未知审计事件类型: {event_type}")
    db.add(AuthAuditLog(event_type=event_type, username=username or "", ip=ip or "unknown", detail=detail))
    try:
        await db.commit()
    except Exception:  # noqa: BLE001
        # 审计失败不能拖垮登录/登出主流程
        logger.error("审计写入失败 event=%s username=%s", event_type, username, exc_info=True)
        try:
            await db.rollback()
        except Exception:  # noqa: BLE001
            pass