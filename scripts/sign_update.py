"""Sign the final Windows installer, after any Authenticode processing."""
import argparse
import base64
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CLIENT = ROOT / "client"
CONFIG = CLIENT / "src-tauri" / "tauri.conf.json"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("installer", type=Path)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--verify", action="store_true", help="also verify with the minisign CLI")
    args = parser.parse_args()
    exe = args.installer.resolve(strict=True)
    config = json.loads(CONFIG.read_text(encoding="utf8"))
    version = config["version"]
    package = json.loads((CLIENT / "package.json").read_text(encoding="utf8"))
    if (not re.fullmatch(r"\d+\.\d+\.\d+", version)
            or args.tag != "v" + version or package["version"] != version
            or exe.name != f"MinCal_{version}_x64-setup.exe"):
        parser.error("tag, Tauri version, package version and x64 installer must match")
    if not (os.getenv("TAURI_SIGNING_PRIVATE_KEY") or os.getenv("TAURI_SIGNING_PRIVATE_KEY_PATH")):
        parser.error("missing Tauri updater signing key")
    env = os.environ.copy()
    env.setdefault("TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "")
    cli = CLIENT / "node_modules" / "@tauri-apps" / "cli" / "tauri.js"
    subprocess.run(["node", str(cli), "signer", "sign", "--app-version", version, str(exe)],
                   env=env, check=True, cwd=CLIENT, stdout=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
    signature = Path(str(exe) + ".sig").read_text(encoding="utf8").strip()
    if args.verify:
        with tempfile.TemporaryDirectory() as tmp:
            public = Path(tmp) / "updater.pub"
            detached = Path(tmp) / "installer.minisig"
            public.write_bytes(base64.b64decode(config["plugins"]["updater"]["pubkey"], validate=True))
            detached.write_bytes(base64.b64decode(signature, validate=True))
            subprocess.run(["minisign", "-Vm", str(exe), "-p", str(public), "-x", str(detached)], check=True)
    manifest = {
        "version": version,
        "notes": f"MinCal {version}",
        "pub_date": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "platforms": {"windows-x86_64": {
            "url": f"https://github.com/JasonWod/MinCal/releases/download/{args.tag}/{exe.name}",
            "signature": signature,
        }},
    }
    path = exe.with_name("latest.json")
    path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf8")
    print(f"Signed {exe.name} for {args.tag} and wrote {path}")


if __name__ == "__main__":
    main()
