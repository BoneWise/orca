#!/usr/bin/python3
"""Offline Codex app-server fixture. Install only below a verified throwaway WSL home."""

import base64
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import sys
import time

root = Path(__file__).resolve().parent
state_path = root / "provider-state.json"
control_path = root / "provider-control.json"
log_path = root / "provider-events.jsonl"
window_epoch = int(Path(__file__).stat().st_mtime)

def record(**fields):
    with log_path.open("a") as log:
        fcntl.flock(log, fcntl.LOCK_EX)
        log.write(json.dumps(fields) + "\n")

env = {key: os.getenv(key) for key in ("CODEX_HOME", "WSL_DISTRO_NAME")}
record(event="launch", environment=env)
if "--version" in sys.argv:
    print("codex-cli 0.150.0")
    sys.exit()
if sys.argv[1:] == ["login"]:
    control = json.loads(control_path.read_text())
    run_home = Path(control["throwawayHome"]).resolve(strict=True)
    login_home = Path(env["CODEX_HOME"]).resolve(strict=True)
    if root != run_home / ".local" / "bin" or not login_home.is_relative_to(run_home) or login_home == run_home:
        sys.exit("Fixture login refused outside the designated throwaway home")
    label = control["nextLogin"]
    if label not in ("a", "b", "c"):
        sys.exit("Fixture login requires account a, b or c")
    email = f"{label}@example.invalid"
    payload = base64.urlsafe_b64encode(json.dumps({"email": email, "exp": int(time.time()) + 86400}).encode()).decode().rstrip("=")
    fake_token = f"e30.{payload}.fixture"
    for name in ("config.toml", "auth.json"):
        if (login_home / name).is_symlink():
            sys.exit("Fixture login refused a symlinked credential file")
    (login_home / "config.toml").write_text('chatgpt_base_url = "http://127.0.0.1:1"\n')
    (login_home / "auth.json").write_text(json.dumps({
        "auth_mode": "chatgpt",
        "last_refresh": datetime.now(timezone.utc).isoformat(),
        "tokens": {"access_token": fake_token, "id_token": fake_token, "refresh_token": "fixture-refresh", "account_id": f"fixture-{label}"},
    }))
    print("Fixture login complete", flush=True)
    sys.exit()
if "app-server" not in sys.argv:
    print("Offline Codex fixture", flush=True)
    for line in sys.stdin:
        if line.strip() in ("exit", "/exit"):
            break
    sys.exit()

for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    method = request["method"]
    control = json.loads(control_path.read_text()) if control_path.exists() else {}
    reply = {"jsonrpc": "2.0", "id": request["id"]}
    delay = False
    if method == "initialize":
        reply["result"] = {"userAgent": "codex-fixture/0.150.0"}
    elif method == "account/read":
        reply["result"] = {"account": {"type": "chatgpt", "email": "fixture@example.invalid", "planType": "plus"}}
    elif method == "account/rateLimits/read" and env["CODEX_HOME"] in control.get("failHomes", []):
        reply["error"] = {"code": -32603, "message": "Fixture usage failure"}
    elif method == "account/rateLimits/read":
        with state_path.open("a+") as state_file:
            fcntl.flock(state_file, fcntl.LOCK_EX)
            state_file.seek(0)
            consumed = bool(json.loads(state_file.read() or "{}"))
        reply["result"] = {
            "rateLimits": {"planType": "plus", "primary": {
                "usedPercent": 0 if consumed else 100,
                "windowDurationMins": 300,
                "resetsAt": window_epoch + 3600,
            }},
            "rateLimitResetCredits": {
                "availableCount": 0 if consumed else 1,
                "nextExpiresAt": None if consumed else window_epoch + 86400,
            },
        }
    elif method == "account/rateLimitResetCredit/consume":
        key = request["params"]["idempotencyKey"]
        with state_path.open("a+") as state_file:
            fcntl.flock(state_file, fcntl.LOCK_EX)
            state_file.seek(0)
            spent = json.loads(state_file.read() or "{}")
            outcome = spent.get(key, "reset" if not spent else "noCredit")
            fresh_spend = not spent
            if fresh_spend:
                state_file.seek(0)
                state_file.truncate()
                json.dump({key: outcome}, state_file)
        record(event="consume", key=key, outcome=outcome, freshSpend=fresh_spend, environment=env)
        delay = fresh_spend and control.get("timeoutFirstSpend", False)
        reply["result"] = {"outcome": outcome}
    else:
        reply["error"] = {"code": -32601, "message": "Unknown fixture method"}
    if method != "account/rateLimitResetCredit/consume":
        record(event=method, environment=env, error=reply.get("error"))
    if delay:
        continue
    print(json.dumps(reply), flush=True)
