"""US-012 会话安全：HttpOnly 会话 cookie + double-submit CSRF 防护。

设计要点：
  * mincal_session cookie 存放 access token（HttpOnly，JS 读不到）；
    csrf_token cookie 存放随机令牌（非 HttpOnly，前端 JS 需要读出来放进请求头）。
  * CSRF 采用 double-submit：非 GET/HEAD/OPTIONS 且携带会话 cookie 的请求，
    要求 X-CSRF-Token 头与 csrf_token cookie 一致，否则 403。
  * 过渡期兼容：请求完全不带会话 cookie 时（纯 Authorization: Bearer 的
    API 客户端，如脚本/旧版前端）不做 CSRF 校验——Bearer 令牌不会被浏览器
    自动携带，本身没有 CSRF 攻击面。一旦登录签发了会话 cookie 即强制校验。
"""
import secrets

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse

from app.config import get_settings

SESSION_COOKIE = "mincal_session"
CSRF_COOKIE = "csrf_token"
CSRF_HEADER = "x-csrf-token"

# 豁免路径：健康检查、OpenAPI 文档、以及尚无会话可保护的认证端点
# （login/register/refresh 是 cookie 的签发点，本身不可能先有 csrf cookie）
EXEMPT_PATHS = frozenset({
    "/health",
    "/docs", "/docs/oauth2-redirect", "/redoc", "/openapi.json",
    "/auth/login", "/auth/register", "/auth/refresh",
})

_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def generate_csrf_token() -> str:
    """CSRF token：secrets.token_urlsafe（US-012 验收要求）。"""
    return secrets.token_urlsafe(32)


def set_session_cookies(response, access_token: str, csrf_token: str) -> None:
    """登录/注册成功后签发会话 cookie。

    - mincal_session：HttpOnly + SameSite=Lax，JS 不可读，防 XSS 窃取；
    - csrf_token：非 HttpOnly（double-submit 需要前端 JS 读取后放进请求头）。
    Secure 标志由 MINCAL_SECURE_COOKIES 控制，开发环境默认 False。
    """
    settings = get_settings()
    common = {
        "samesite": "lax",
        "secure": settings.mincal_secure_cookies,
        "path": "/",
    }
    response.set_cookie(
        SESSION_COOKIE,
        access_token,
        httponly=True,
        max_age=settings.jwt_expire_hours * 3600,
        **common,
    )
    response.set_cookie(CSRF_COOKIE, csrf_token, max_age=settings.jwt_expire_hours * 3600, **common)


def clear_session_cookies(response) -> None:
    """登出时清除会话 cookie 与 CSRF cookie。"""
    settings = get_settings()
    common = {
        "path": "/",
        "samesite": "lax",
        "secure": settings.mincal_secure_cookies,
    }
    response.delete_cookie(SESSION_COOKIE, **common)
    response.delete_cookie(CSRF_COOKIE, **common)


class CSRFProtectMiddleware(BaseHTTPMiddleware):
    """double-submit cookie 校验中间件（US-012 / A06）。"""

    async def dispatch(self, request, call_next):
        if request.method.upper() in _SAFE_METHODS or request.url.path in EXEMPT_PATHS:
            return await call_next(request)
        # 过渡期：无会话 cookie 的纯 Bearer 客户端不受 CSRF 约束
        if SESSION_COOKIE not in request.cookies:
            return await call_next(request)
        header = request.headers.get(CSRF_HEADER, "")
        cookie = request.cookies.get(CSRF_COOKIE, "")
        if not header or not cookie or header != cookie:
            return JSONResponse(status_code=403, content={"detail": "CSRF 校验失败"})
        return await call_next(request)