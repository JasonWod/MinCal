"""向后兼容入口：token/密码工具已迁移至 app.auth.tokens（US-004）。

deps.py 与 sync/router.py 等既有引用方无需改动。
"""
from app.auth.tokens import (  # noqa: F401
    create_access_token,
    create_refresh_token,
    decode_token,
    hash_password,
    pwd_context,
    settings,
    verify_password,
)

__all__ = [
    "create_access_token",
    "create_refresh_token",
    "decode_token",
    "hash_password",
    "verify_password",
]