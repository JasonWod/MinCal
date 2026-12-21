from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from typing import Optional

from app.auth.password_policy import check_password_strength
from app.users.profile import display_name


class UserCreate(BaseModel):
    username: str = Field(..., min_length=3, max_length=64)
    password: str = Field(..., min_length=4, max_length=128)
    display_name: str | None = Field(None, max_length=128)
    color: str = Field("#4F46E5", pattern=r"^#[0-9a-fA-F]{6}$")
    email: Optional[str] = None
    timezone: str = "Asia/Shanghai"

    @field_validator("username")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("用户名不能为空")
        return value

    @field_validator("password")
    @classmethod
    def _password_strength(cls, v: str) -> str:
        # A04：注册/改密入口强制密码策略（至少 12 位，含大小写字母与数字）
        problems = check_password_strength(v)
        if problems:
            raise ValueError("密码不符合策略：" + "；".join(problems))
        return v


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    username: str
    display_name: str
    email: Optional[str] = None
    timezone: str
    color: str

    @classmethod
    def from_user(cls, user) -> "UserOut":
        return cls(
            id=str(user.id), username=user.username,
            display_name=display_name(user.username, user.display_name),
            email=user.email, timezone=user.timezone, color=user.color,
        )


class UserUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    display_name: str | None = Field(None, max_length=128)
    color: str = Field(default="#4F46E5", pattern=r"^#[0-9a-fA-F]{6}$")

    @model_validator(mode="after")
    def require_change(self):
        if not self.model_fields_set:
            raise ValueError("请提供姓名或颜色")
        return self


class TokenPair(BaseModel):
    access_token: str
    refresh_token: str
    token_type: str = "bearer"
    display_name: str


class LoginRequest(BaseModel):
    # A03：非空 + 长度上限，畸形输入由 Pydantic 拒绝为 422
    username: str = Field(..., min_length=1, max_length=512)
    password: str = Field(..., min_length=1, max_length=512)


class RefreshRequest(BaseModel):
    refresh_token: str

