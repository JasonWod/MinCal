"""Update the running MinCal Docker Compose service from a stable GitHub tag."""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPO = "JasonWod/MinCal"
SERVICE = "mincal-server"
COMPOSE = ("docker", "compose")
PROBE = """
import json,urllib.request
def get(path):
    with urllib.request.urlopen("http://127.0.0.1:8000/" + path, timeout=4) as r:
        return json.load(r)
h = get("health")
if h.get("service") != "mincal" or h.get("database") != "up" or h.get("status") != "ok":
    raise RuntimeError("service not ready")
print(get("openapi.json")["info"]["version"])
"""


def version(value: str) -> tuple[int, ...]:
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", value):
        raise ValueError(f"无效的正式版本号 {value!r}")
    return tuple(map(int, value.split(".")))


def release(requested: str | None) -> str:
    if requested is not None:
        version(requested)
    path = f"tags/v{requested}" if requested else "latest"
    url = f"https://api.github.com/repos/{REPO}/releases/{path}"
    with urllib.request.urlopen(url, timeout=15) as response:
        info = json.load(response)
    tag = info.get("tag_name", "")
    if info.get("draft") or info.get("prerelease") or not tag.startswith("v"):
        raise ValueError("仅允许更新到正式发布的 vX.Y.Z 版本")
    version(tag[1:])
    if requested and tag[1:] != requested:
        raise ValueError("发布标签与请求不匹配")
    return tag[1:]


def run(*args: str, timeout: int = 60, stream: bool = False) -> str:
    result = subprocess.run(
        args, cwd=ROOT, check=True, text=True, timeout=timeout,
        stdout=None if stream else subprocess.PIPE,
        stderr=None if stream else subprocess.PIPE,
    )
    return (result.stdout or "").strip()


def container() -> tuple[str, str, str]:
    cid = run(*COMPOSE, "ps", "-q", SERVICE)
    if not cid or len(cid.splitlines()) != 1:
        raise RuntimeError("请先在项目目录启动单实例 mincal-server 服务")
    image = run("docker", "inspect", "--format", "{{.Image}} {{.Config.Image}}", cid)
    image_id, tag = image.split()
    if not image_id.startswith("sha256:") or "@" in tag or tag.startswith("sha256:"):
        raise RuntimeError("当前镜像未使用可更新的标签")
    return cid, image_id, tag


def running_version(cid: str) -> str:
    result = run("docker", "exec", cid, "python", "-c", PROBE, timeout=12)
    version(result)
    return result


def build(target: str) -> str:
    # A tag-specific remote context keeps .env, local edits and unrelated files
    # out of the build. Do not change the running service's tag until it succeeds.
    version(target)
    source = f"https://github.com/{REPO}.git#v{target}:backend"
    with tempfile.TemporaryDirectory(prefix="mincal-build-") as tmp:
        iid = Path(tmp) / "image-id"
        run("docker", "build", "--load", "--iidfile", str(iid), source, stream=True, timeout=1800)
        image_id = iid.read_text().strip()
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", image_id):
            raise RuntimeError("未取得新镜像 ID")
        return image_id


def activate(image_id: str, tag: str, expected: str, wait: int) -> None:
    run("docker", "image", "tag", image_id, tag)
    run(*COMPOSE, "up", "-d", "--no-deps", "--no-build", "--pull", "never",
        "--force-recreate", SERVICE, timeout=180, stream=True)
    deadline = time.monotonic() + wait
    while True:
        try:
            cid, active, _ = container()
            if active != image_id:
                raise RuntimeError("Compose 使用了其他镜像，请核对服务配置")
            if running_version(cid) != expected:
                raise RuntimeError("已启动的版本与目标不符")
            return
        except (subprocess.SubprocessError, ValueError):
            if time.monotonic() >= deadline:
                raise RuntimeError(f"版本 {expected} 未通过健康检查") from None
            time.sleep(2)


def update(target: str, check: bool, wait: int) -> None:
    initial = container()
    cid, old_image, tag = initial
    current = running_version(cid)
    print(f"运行版本 {current}，目标版本 {target}", flush=True)
    if version(target) <= version(current):
        print("无需更新，已阻止重复安装或降级。")
        return
    if check:
        print("有可用更新。去掉 --check 即可安装。")
        return
    candidate = build(target)
    if container() != initial or run("docker", "image", "inspect", "--format", "{{.Id}}", tag) != old_image:
        raise RuntimeError("构建期间容器或镜像标签已发生变化，已取消切换")
    backup = f"mincal-server-backup:{current}-{old_image[7:19]}"
    run("docker", "image", "tag", old_image, backup)
    print(f"旧镜像保留为 {backup}", flush=True)
    try:
        activate(candidate, tag, target, wait)
    except (Exception, KeyboardInterrupt) as error:
        print("新版本启动失败，正在恢复原镜像。", file=sys.stderr)
        try:
            activate(old_image, tag, current, wait)
        except Exception as rollback:
            raise RuntimeError(f"自动回退失败，请检查服务日志。备用镜像为 {backup}") from rollback
        raise RuntimeError(f"已恢复 {current}。更新失败原因 {error}") from error
    print(f"已更新至 {target}，服务及数据库健康检查通过。")


def main() -> int:
    parser = argparse.ArgumentParser(description="更新 MinCal Docker Compose 服务端")
    parser.add_argument("--check", action="store_true", help="只检查版本")
    parser.add_argument("--version", help="指定已发布的正式版本，例如 0.4.0")
    parser.add_argument("--wait", type=int, default=90, help="健康检查等待秒数，默认 90")
    args = parser.parse_args()
    if args.wait <= 0:
        parser.error("--wait 必须大于零")
    try:
        update(release(args.version), args.check, args.wait)
    except subprocess.CalledProcessError as error:
        print(f"命令 {error.cmd[0]} 执行失败，请检查 Docker、Compose 与 .env 配置", file=sys.stderr)
        return 1
    except (ValueError, OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
