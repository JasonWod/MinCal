"""Test orchestration without contacting GitHub or the host Docker daemon."""
import importlib.util
import io
import json
from pathlib import Path
import subprocess
from unittest.mock import Mock, call

import pytest


path = Path(__file__).resolve().parents[2] / "scripts" / "update_server.py"
spec = importlib.util.spec_from_file_location("mincal_update_server", path)
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)
OLD = "sha256:" + "a" * 64
NEW = "sha256:" + "b" * 64
TAG = "mincal-mincal-server"
ACTIVE = ("cid", OLD, TAG)


@pytest.fixture
def ops(monkeypatch):
    mock = Mock()
    for name, result in (("container", ACTIVE), ("running_version", "0.3.0"),
                         ("build", NEW), ("activate", None), ("run", OLD)):
        method = getattr(mock, name)
        method.return_value = result
        monkeypatch.setattr(cli, name, method)
    return mock


@pytest.mark.parametrize("value", ["v0.4.0", "1.0.0-beta.1", "0.0", "1.2.3/other", "1.2.3\n"])
def test_validate_release(value):
    with pytest.raises(ValueError):
        cli.version(value)


def test_excludes_preview_and_wrong_tag(monkeypatch):
    for data in ({"tag_name": "v0.4.0", "draft": True},
                 {"tag_name": "v0.4.0", "prerelease": True}, {"tag_name": "v0.5.0"}):
        monkeypatch.setattr(cli.urllib.request, "urlopen", lambda *a, **kw: io.StringIO(json.dumps(data)))
        with pytest.raises(ValueError):
            cli.release("0.4.0")


@pytest.mark.parametrize(("target", "check"), [("0.4.0", True), ("0.3.0", False), ("0.2.9", False)])
def test_check_and_no_downgrade(ops, target, check):
    cli.update(target, check, 90)
    ops.build.assert_not_called()
    ops.activate.assert_not_called()


def test_new_install(ops):
    cli.update("0.10.0", False, 90)
    ops.build.assert_called_once_with("0.10.0")
    ops.activate.assert_called_once_with(NEW, TAG, "0.10.0", 90)
    assert ops.run.call_args.args[3] == OLD


def test_reject_concurrent_change(ops):
    ops.container.side_effect = [ACTIVE, ("replacement", NEW, TAG)]
    with pytest.raises(RuntimeError, match="取消切换"):
        cli.update("0.4.0", False, 90)
    ops.activate.assert_not_called()


def test_build_failure_does_not_replace_container(ops):
    ops.build.side_effect = subprocess.CalledProcessError(1, ["docker", "build"])
    with pytest.raises(subprocess.CalledProcessError):
        cli.update("0.4.0", False, 90)
    ops.activate.assert_not_called()


def test_rolls_back_and_reports_failure(ops):
    ops.activate.side_effect = [RuntimeError("unhealthy"), None]
    with pytest.raises(RuntimeError, match="已恢复"):
        cli.update("0.4.0", False, 90)
    assert ops.activate.call_args_list == [
        call(NEW, TAG, "0.4.0", 90), call(OLD, TAG, "0.3.0", 90),
    ]


def test_activation_checks_served_version(monkeypatch):
    monkeypatch.setattr(cli, "run", Mock())
    monkeypatch.setattr(cli, "container", lambda: ("cid", NEW, TAG))
    monkeypatch.setattr(cli, "running_version", lambda cid: "0.3.0")
    with pytest.raises(RuntimeError, match="版本与目标不符"):
        cli.activate(NEW, TAG, "0.4.0", 30)


def test_docker_commands_use_only_tagged_backend_and_one_service(monkeypatch):
    commands = []

    def command(*args, **kwargs):
        commands.append(args)
        if args[:2] == ("docker", "build"):
            Path(args[args.index("--iidfile") + 1]).write_text(NEW)
        elif args[:3] == ("docker", "compose", "ps"):
            return "upgraded"
        elif args[:2] == ("docker", "inspect"):
            return NEW + " " + TAG
        elif args[:2] == ("docker", "exec"):
            return "0.4.0"
        return ""

    monkeypatch.setattr(cli, "run", command)
    image = cli.build("0.4.0")
    cli.activate(image, TAG, "0.4.0", 1)
    assert commands[0][-1] == "https://github.com/JasonWod/MinCal.git#v0.4.0:backend"
    assert commands[1] == ("docker", "image", "tag", NEW, TAG)
    assert commands[2] == ("docker", "compose", "up", "-d", "--no-deps", "--no-build",
                           "--pull", "never", "--force-recreate", "mincal-server")
    assert commands[-1][:4] == ("docker", "exec", "upgraded", "python")
    assert 'get("health")' in commands[-1][-1]
