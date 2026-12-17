"""密码与 JWT 工具（US-004 / US-008）。

载荷携带 user_id 与 token_version；deps 校验时与库中当前值比对，
不一致（改密/登出所有设备后）返回 401。
refresh token 载荷额外携带 jti = family_id（同一次登录会话的族标识），
入库时只存 hmac_sha256(token)，不存明文。
密码哈希使用 bcrypt（passlib 后端），不存明文。
"""
import hashlib
import hmac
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


def create_access_token(user_id: uuid.UUID, username: str, token_version: int = 1, family_id: str | None = None) -> str:
    expire = datetime.now(timezone.utc) + timedelta(hours=settings.jwt_expire_hours)
    payload = {
        "sub": str(user_id),
        "user_id": str(user_id),
        "username": username,
        "token_version": token_version,
        "exp": expire,
        "type": "access",
    }
    # US-012：携带 family_id（fid），登出时可精确吊销本次登录会话的 family，
    # 而不影响该用户其他设备上的会话。
    if family_id:
        payload["fid"] = str(family_id)
    return jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def create_refresh_token(user_id: uuid.UUID, token_version: int = 1, family_id: str | None = None) -> str:
    """签发 refresh JWT；jti 即 family_id（同一登录会话轮换时保持不变）。"""
    expire = datetime.now(timezone.utc) + timedelta(days=settings.refresh_expire_days)
    payload = {
        "sub": str(user_id),
        "user_id": str(user_id),
        "token_version": token_version,
        "jti": str(family_id or uuid.uuid4()),
        "exp": expire,
        "type": "refresh",
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def hash_refresh_token(token: str) -> str:
    """refresh token 落库用的 HMAC-SHA256 摘要（hex，64 字符）。"""
    return hmac.new(settings.jwt_secret.encode("utf-8"), token.encode("utf-8"), hashlib.sha256).hexdigest()


def decode_token(token: str) -> Optional[dict]:
    try:
        return jwt.decode(token, settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    except JWTError:
        return None