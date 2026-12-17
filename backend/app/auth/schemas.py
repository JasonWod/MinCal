from pydantic import BaseModel, Field, field_validator
from typing import Optional

from app.auth.password_policy import check_password_strength


class UserCreate(BaseModel):
    username: str = Field(..., min_length=3, max_length=64)
    password: str = Field(..., min_length=4, max_length=128)
    display_name: str = Field(..., min_length=1, max_length=128)
    email: Optional[str] = None
    timezone: str = "Asia/Shanghai"

    @field_validator("password")
    @classmethod
    def _password_strength(cls, v: str) -> str:
        # A04：注册/改密入口强制密码策略（至少 12 位，含大小写字母与数字）
        problems = check_password_strength(v)
        if problems:
            raise ValueError("密码不符合策略：" + "；".join(problems))
        return v


class UserOut(BaseModel):
    id: str
    username: str
    display_name: str
    email: Optional[str] = None
    timezone: str
    color: str

    class Config:
        from_attributes = True


class UserUpdate(BaseModel):
    display_name: Optional[str] = None
    email: Optional[str] = None
    timezone: Optional[str] = None
    color: Optional[str] = None


class TokenPair(BaseModel):
    access_token: str
    refresh_token: str
    token_type: str = "bearer"


class LoginRequest(BaseModel):
    # A03：非空 + 长度上限，畸形输入由 Pydantic 拒绝为 422
    username: str = Field(..., min_length=1, max_length=512)
    password: str = Field(..., min_length=1, max_length=512)


class RefreshRequest(BaseModel):
    refresh_token: str

