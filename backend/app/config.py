from pydantic_settings import BaseSettings
from functools import lru_cache


class Settings(BaseSettings):
    database_url: str = "postgresql+asyncpg://mincal:CHANGE_ME@localhost:5432/mincal"
    jwt_secret: str = "mincal-dev-secret-change-in-production"
    jwt_algorithm: str = "HS256"
    jwt_expire_hours: int = 24
    refresh_expire_days: int = 30
    # CORS 白名单必须覆盖应用自身的每一个来源，否则 WebView 里的请求会被整体拦掉：
    #  - 127.0.0.1:25173  对应 tauri.conf.json 的 devUrl（注意 localhost 与 127.0.0.1
    #    是两个不同的 origin，只写 localhost 在开发期会跨域失败）
    #  - tauri://localhost       打包后的 Linux/macOS WebView origin
    #  - http://tauri.localhost  打包后的 Windows WebView origin
    # 这些都由框架自身产生、第三方无法伪造，加入白名单不放大攻击面。
    cors_origins: str = (
        "http://localhost,http://127.0.0.1,"
        "http://localhost:25173,http://127.0.0.1:25173,"
        "tauri://localhost,http://tauri.localhost"
    )

    class Config:
        env_file = ".env"


@lru_cache()
def get_settings() -> Settings:
    return Settings()
