"""密码与 JWT 工具（US-004）。

载荷携带 user_id 与 token_version（A：JWT 载荷要求）。
token_version 的校验（改密后旧令牌失效）在后续故事实现，本故事只保证签发的载荷正确。
密码哈希使用 bcrypt（passlib 后端），不存明文。
"""
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from jose import jwt, JWTError
from passlib.context import CryptContext

from app.config import get_settings

settings = get_settings()
pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")


def hash_password(password: str) -> str:
    return pwd_context.hash(password)


def verify_password(plain: str, hashed: str) -> bool:
    return pwd_context.verify(plain, hashed)


def extract_salt(password_hash: str) -> str:
    """bcrypt 摘要内嵌盐：前 29 字符为 "$2b$成本$22位盐"。仅用于展示/审计。"""
    return password_hash[:29] if password_hash.startswith("$2") else ""


def create_access_token(user_id: uuid.UUID, username: str, token_version: int = 1) -> str:
    expire = datetime.now(timezone.utc) + timedelta(hours=settings.jwt_expire_hours)
    payload = {
        "sub": str(user_id),
        "user_id": str(user_id),
        "username": username,
        "token_version": token_version,
        "exp": expire,
        "type": "access",
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def create_refresh_token(user_id: uuid.UUID, token_version: int = 1) -> str:
    expire = datetime.now(timezone.utc) + timedelta(days=settings.refresh_expire_days)
    payload = {
        "sub": str(user_id),
        "user_id": str(user_id),
        "token_version": token_version,
        "exp": expire,
        "type": "refresh",
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def decode_token(token: str) -> Optional[dict]:
    try:
        return jwt.decode(token, settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    except JWTError:
        return None