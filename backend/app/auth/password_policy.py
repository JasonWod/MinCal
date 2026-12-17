"""登录安全策略（US-001）：密码强度 + 失败锁定 + 限速。

覆盖审计项：
  * A04 弱口令：check_password_strength（至少 12 位，含大小写字母与数字）
  * A07 暴力破解：同一 username 连续 5 次失败锁定 15 分钟
  * A09 限速：同一 username 每分钟最多 5 次尝试

说明：计数与锁定为进程内内存实现（单进程部署够用），多进程部署时应替换为 Redis 等共享存储。
"""
import logging
import time
from collections import defaultdict, deque

logger = logging.getLogger("mincal.auth")

# --- 密码策略（A04）---
MIN_PASSWORD_LENGTH = 12

# --- 失败锁定（A07）---
LOCK_THRESHOLD = 5          # 连续失败次数达到该值即锁定
LOCK_SECONDS = 15 * 60      # 锁定 15 分钟

# --- 限速（A09）---
RATE_LIMIT_MAX = 5           # 窗口内最多尝试次数
RATE_WINDOW_SECONDS = 60      # 窗口长度 1 分钟

RATE_LIMIT_MESSAGE = "尝试过于频繁，请稍后再试"


def check_password_strength(password: str) -> list[str]:
    """返回密码不满足策略的原因列表；空列表表示通过。"""
    problems = []
    if len(password) < MIN_PASSWORD_LENGTH:
        problems.append(f"长度至少 {MIN_PASSWORD_LENGTH} 位")
    if not any(c.isupper() for c in password):
        problems.append("需包含大写字母")
    if not any(c.islower() for c in password):
        problems.append("需包含小写字母")
    if not any(c.isdigit() for c in password):
        problems.append("需包含数字")
    return problems


class LoginGuard:
    """登录失败计数与限速。时钟可注入，便于测试锁定/窗口过期。"""

    def __init__(self, clock=time.monotonic):
        self._clock = clock
        self._failures = defaultdict(deque)   # username -> 失败时间戳
        self._locked_until = {}               # username -> 锁定到期时间戳
        self._attempts = defaultdict(deque)   # username -> 窗口内尝试时间戳

    def check(self, username: str) -> str:
        """返回 'ok' / 'locked' / 'rate_limited'，并在放行时登记一次尝试。"""
        if self.is_locked(username):
            return "locked"
        now = self._clock()
        q = self._attempts[username]
        while q and now - q[0] > RATE_WINDOW_SECONDS:
            q.popleft()
        if len(q) >= RATE_LIMIT_MAX:
            return "rate_limited"
        q.append(now)
        return "ok"

    def is_locked(self, username: str) -> bool:
        until = self._locked_until.get(username)
        if until is None:
            return False
        if self._clock() >= until:
            # 锁定到期：清除锁定与历史失败，重新计数
            self._locked_until.pop(username, None)
            self._failures[username].clear()
            return False
        return True

    def record_failure(self, username: str) -> None:
        q = self._failures[username]
        q.append(self._clock())
        while len(q) > LOCK_THRESHOLD:
            q.popleft()
        if len(q) >= LOCK_THRESHOLD:
            self._locked_until[username] = q[-1] + LOCK_SECONDS
            logger.warning(
                "username=%s 连续失败 %d 次，锁定 %d 秒",
                username, LOCK_THRESHOLD, LOCK_SECONDS,
            )

    def record_success(self, username: str) -> None:
        self._failures.pop(username, None)
        self._locked_until.pop(username, None)


# 进程内单例；测试可通过 monkeypatch 替换
login_guard = LoginGuard()