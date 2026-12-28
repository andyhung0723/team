"""Subscription quota from records the CLIs already keep locally. Never read credentials."""

from datetime import datetime
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

MINUTE_MS = 60_000
HOUR = 60
WEEK = 7 * 24 * HOUR
TAIL_BYTES = 512 * 1024
RECENT_ROLLOUTS = 3
AGY_TTL_MS = 5 * 60_000
AGY_TIMEOUT_SECONDS = 6
KEPT_SESSIONS = 50
AGY_WINDOWS = {"5h": 5 * HOUR, "weekly": WEEK}


def read(path):
    try:
        value = json.loads(path.read_text())
        return value if isinstance(value, dict) else {}
    except (ValueError, OSError):
        return {}


def milliseconds(value):
    if isinstance(value, (int, float)):
        return int(value * 1000)
    if not value:
        return None
    # Python 3.9 的 fromisoformat 不接受 Z，也不接受奈秒
    text = re.sub(r"(\.\d{6})\d+", r"\1", value.replace("Z", "+00:00"))
    return int(datetime.fromisoformat(text).timestamp() * 1000)


def window(minutes, used, resets):
    return dict(minutes=minutes, used=round(used), resetsAt=milliseconds(resets))


def report(at, windows):
    return dict(at=at, windows=sorted(windows, key=lambda w: w["minutes"] or WEEK * 9))


def stamped(at, since, windows):
    """at 是記下的時間，since 是這個數字最早可能拿到的時間，不知道就是 0。"""
    return report(at, [dict(item, at=at, since=since) for item in windows])


def later(old, new):
    """用量在同一個週期內也會變小，不能一律取較大的值。閒置的對話又會重寫舊數字，所以分不出先後時才取較大的。"""

    def period(item):
        # 還沒開始計算的週期沒有重置時間，會晚於任何已開始的週期
        resets = item["resetsAt"] or item["at"] + item["minutes"] * MINUTE_MS
        return round(resets / MINUTE_MS)

    if period(old) != period(new):
        return max(old, new, key=period)
    if new["since"] >= old["at"]:
        return new
    if old["since"] >= new["at"]:
        return old
    return max(old, new, key=lambda item: (item["used"], item["at"]))


def newest(reports):
    best = {}
    for source in reports:
        for item in source["windows"]:
            if item["minutes"]:
                # 舊版存的數字沒有自己的時間，用整筆的
                item = dict(dict(at=source["at"] or 0, since=0), **item)
                known = best.get(item["minutes"])
                best[item["minutes"]] = later(known, item) if known else item
    return report(
        min((item["at"] for item in best.values()), default=None), best.values()
    )


def claude_cache(path):
    """Claude Code 自己記下的用量。同一檔案還有帳號資料，只取用量欄位。"""
    cached = read(path).get("cachedUsageUtilization") or {}
    usage = cached.get("utilization") or {}
    windows = []
    for name, minutes in (("five_hour", 5 * HOUR), ("seven_day", WEEK)):
        item = usage.get(name) or {}
        if item.get("utilization") is not None:
            windows.append(window(minutes, item["utilization"], item.get("resets_at")))
    extra = usage.get("extra_usage") or {}
    if extra.get("is_enabled") and extra.get("utilization") is not None:
        scale = 10 ** (extra.get("decimal_places") or 0)
        windows.append(
            dict(
                window(None, extra["utilization"], None),
                spent=extra["used_credits"] / scale,
                limit=extra["monthly_limit"] / scale,
                currency=extra.get("currency"),
            )
        )
    fetched = cached.get("fetchedAtMs") or 0
    return stamped(fetched, fetched, windows)


def received_since(sessions, status, at):
    """API 時間有增加，代表上次看到這個對話之後收過新回覆。沒增加就是在重寫舊數字，回傳 None。"""
    session = status.get("session_id")
    spent = (status.get("cost") or {}).get("total_api_duration_ms")
    if not session or spent is None:
        return 0
    before = sessions.get(session)
    sessions[session] = dict(spent=spent, at=at)
    if not before or spent < before["spent"]:
        return 0
    return before["at"] if spent > before["spent"] else None


def track_statusline(path, directories, store):
    """statusline 由所有帳號的 Session 輪流覆寫，要記住各帳號最後一次的數字。"""
    status = read(path)
    transcript = str(status.get("transcript_path", ""))
    owner = next(
        (d for d in directories if transcript.startswith(str(d) + os.sep)), None
    )
    limits = status.get("rate_limits") or {}
    windows = [
        window(minutes, limits[name]["used_percentage"], limits[name].get("resets_at"))
        for name, minutes in (("five_hour", 5 * HOUR), ("seven_day", WEEK))
        if (limits.get(name) or {}).get("used_percentage") is not None
    ]
    if not owner or not windows:
        return
    at = path.stat().st_mtime_ns // 1_000_000
    saved = read(store)
    known = saved.get(str(owner)) or report(None, [])
    sessions = dict(known.get("sessions") or {})
    since = received_since(sessions, status, at)
    readings = [known] if since is None else [known, stamped(at, since, windows)]
    recent = sorted(sessions.items(), key=lambda entry: entry[1]["at"])[-KEPT_SESSIONS:]
    updated = dict(newest(readings), sessions=dict(recent))
    if updated == known:
        return
    saved[str(owner)] = updated
    temporary = store.with_suffix("." + str(os.getpid()) + ".tmp")
    temporary.touch(mode=0o600)
    temporary.write_text(json.dumps(saved))
    temporary.replace(store)


def claude(directory, home, store):
    paths = [directory / ".claude.json"]
    if directory == home / ".claude":
        paths.append(home / ".claude.json")
    cached = [claude_cache(path) for path in paths]
    tracked = read(store).get(str(directory)) or report(None, [])
    latest = newest(cached + [tracked])
    # 額外用量只有快取才有
    extra = [
        (r["at"] or 0, w) for r in cached for w in r["windows"] if not w["minutes"]
    ]
    if not extra:
        return latest
    at, newest_extra = max(extra, key=lambda e: e[0])
    return report(latest["at"] or at, latest["windows"] + [newest_extra])


def codex_rollout(path):
    with path.open("rb") as stream:
        stream.seek(max(0, os.fstat(stream.fileno()).st_size - TAIL_BYTES))
        lines = stream.read().splitlines()
    for line in reversed(lines):
        if b'"rate_limits"' not in line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        limits = (row.get("payload") or {}).get("rate_limits") or {}
        windows = [
            window(item["window_minutes"], item["used_percent"], item.get("resets_at"))
            for item in (limits.get("primary"), limits.get("secondary"))
            if item
        ]
        if windows:
            return report(milliseconds(row["timestamp"]), windows)
    return report(None, [])


def codex(directory):
    paths = sorted(
        directory.glob("sessions/*/*/*/rollout-*.jsonl"),
        key=lambda path: path.stat().st_mtime,
        reverse=True,
    )
    found = [codex_rollout(path) for path in paths[:RECENT_ROLLOUTS]]
    return max(found, key=lambda r: r["at"] or 0, default=report(None, []))


def agy_groups(payload):
    groups = ((payload.get("command") or {}).get("data") or {}).get("groups") or []
    return [
        dict(
            account=re.sub(r" models$", "", group["name"], flags=re.I),
            windows=[
                window(
                    AGY_WINDOWS[bucket["window"]],
                    100 * (1 - bucket["remaining_fraction"]),
                    bucket.get("reset_time"),
                )
                for bucket in group.get("buckets") or []
                if bucket.get("window") in AGY_WINDOWS
            ],
        )
        for group in groups
    ]


def agy_executable(home):
    # Herdr 從圖形介面啟動，PATH 不一定有 ~/.local/bin
    fallback = home / ".local/bin/agy"
    return shutil.which("agy") or (str(fallback) if fallback.exists() else None)


def ask_agy(executable):
    try:
        done = subprocess.run(
            [executable, "-p", "/usage", "--output-format", "json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=AGY_TIMEOUT_SECONDS,
            cwd=tempfile.gettempdir(),
        )
        return agy_groups(json.loads(done.stdout))
    except (
        AttributeError,
        KeyError,
        OSError,
        TypeError,
        ValueError,
        subprocess.TimeoutExpired,
    ):
        return []


def agy(cache, home, now, ask=False, refresh=False):
    """本機沒有紀錄，只能問 CLI。ask 為 False 時只回上次的結果。"""
    saved = read(cache)
    executable = agy_executable(home)
    expired = now - saved.get("triedAt", 0) > AGY_TTL_MS
    if executable and ask and (refresh or expired):
        groups = ask_agy(executable)
        saved.update(triedAt=now, failed=not groups)
        if groups:
            saved.update(at=now, groups=groups)
        cache.write_text(json.dumps(saved))
    groups = saved.get("groups") or []
    if executable and not groups and ask:
        groups = [dict(account=None, windows=[])]
    return [
        dict(
            report(saved.get("at"), group["windows"]),
            provider="agy",
            account=group["account"],
            label=group["account"],
            failed=saved.get("failed", False),
        )
        for group in groups
    ]


def settle(entries, now):
    """重置時間已過的視窗，舊百分比不再有效。"""
    for entry in entries:
        for item in entry["windows"]:
            item["expired"] = bool(item["resetsAt"] and item["resetsAt"] <= now)
    return entries


def current_agy(entries, model):
    def words(value):
        return set(re.findall(r"[a-z]+", (value or "").lower()))

    matched = (entry for entry in entries if words(model) & words(entry["account"]))
    return next(matched, entries[0] if entries else None)
