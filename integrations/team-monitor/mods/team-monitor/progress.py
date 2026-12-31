"""Ask Team for its tasks with `list`, so the panel never judges a status on its own."""

import json
import os
from pathlib import Path
import re
import subprocess
import time

from metrics import digest

# 安裝程式寫的，Herdr 的 PATH 不一定找得到 node
LINK = Path(__file__).with_name("team.json")
VERSION = 1
# 面板 10 秒沒等到就放棄，要早一點說明原因
TIMEOUT = 7
# 有 Worker 開著時，終端機的狀況不會寫進紀錄，每次都要問。
# lost 不算，終端機確定不在了，要接回才會變，那時鎖會跟著動
LIVE = ("running", "waiting_permission", "unknown")
# 側欄、視窗和右側面板各問各的，前後腳問的共用同一份
SHARED_SECONDS = 1
SETTLED_SECONDS = 3600
DAY_SECONDS = 24 * 3600
# 任務、派工用的鎖，還有每次派工的指示和結果，任何一個變了就要重問
WATCHED = (
    "state.json",
    "stages.ndjson",
    "active",
    "runs/*/spec.json",
    "runs/*/result.json",
)
REINSTALL = "，到 integrations/team-monitor 重跑 install.py"


class Unavailable(Exception):
    """讀不到流程，內容是給使用者看的原因。"""


def command():
    try:
        link = json.loads(LINK.read_text())
        nodes, script = link["node"], link["script"]
    except (OSError, ValueError, KeyError, TypeError):
        raise Unavailable("還沒記下 Team 的位置" + REINSTALL) from None
    node = next((path for path in nodes if Path(path).exists()), None)
    if not node:
        raise Unavailable("找不到安裝時用的 Node" + REINSTALL)
    if not Path(script).exists():
        raise Unavailable("找不到安裝時的 Team" + REINSTALL)
    return [node, script]


def reason_of(stderr):
    """Team 自己的錯誤只有一行。Node 當掉時原因夾在堆疊前面，最後一行是版本號。"""
    lines = stderr.strip().splitlines() or ["沒有說明原因"]
    crash = (line for line in lines if re.match(r"\w*Error\b", line))
    return next(crash, lines[-1])[:200]


def ask(home, args):
    try:
        done = subprocess.run(
            [*command(), "list", *args],
            capture_output=True,
            text=True,
            timeout=TIMEOUT,
            cwd=home,
            env={**os.environ, "HOME": str(home)},
        )
    except subprocess.TimeoutExpired:
        raise Unavailable("Team 沒有回應，稍後會再試") from None
    except OSError as error:
        raise Unavailable("Team 無法執行：" + str(error)) from None
    if done.returncode:
        raise Unavailable("Team 讀不到流程：" + reason_of(done.stderr))
    try:
        answer = json.loads(done.stdout)
        version, tasks = answer["version"], answer["tasks"]
    except (ValueError, KeyError, TypeError):
        raise Unavailable("看不懂 Team 的回應" + REINSTALL) from None
    if version != VERSION:
        raise Unavailable("Team 和面板的版本不合" + REINSTALL)
    return tasks


def fingerprint(home):
    records = home / ".local/share/claude-team"
    stamps = []
    for name in WATCHED:
        for path in records.glob("*/projects/*/*/" + name):
            try:
                stamps.append(f"{path} {path.stat().st_mtime_ns}")
            except OSError:
                continue
    return digest("\n".join(sorted(stamps)))


def tasks(db, home, *args):
    db.execute(
        "CREATE TABLE IF NOT EXISTS"
        " progress(request TEXT PRIMARY KEY, stamp TEXT, until REAL, data TEXT)"
    )
    request, stamp, now = json.dumps(args), fingerprint(home), time.time()
    row = db.execute(
        "SELECT data FROM progress WHERE request=? AND stamp=? AND until>?",
        (request, stamp, now),
    ).fetchone()
    if row:
        return json.loads(row[0])
    found = ask(home, args)
    live = any(task["status"] in LIVE for task in found)
    until = now + (SHARED_SECONDS if live else SETTLED_SECONDS)
    with db:
        db.execute("DELETE FROM progress WHERE until<?", (now - DAY_SECONDS,))
        db.execute(
            "INSERT OR REPLACE INTO progress VALUES (?,?,?,?)",
            (request, stamp, until, json.dumps(found)),
        )
    return found
