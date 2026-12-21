"""Display names shared by account, event, and sync responses."""

# These exact local defaults were sent as real names by older clients.
LOCAL_NAMES = ("", "本地用户", "本地账户", "本地账号", "我")


def display_name(username: str, name: str | None) -> str:
    value = (name or "").strip()
    return username.strip() if value in LOCAL_NAMES else value
