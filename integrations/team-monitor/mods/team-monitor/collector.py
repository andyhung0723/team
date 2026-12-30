import json
import os
from pathlib import Path
import re
import shlex
import sys
import time
from datetime import datetime

import environment
import flow
import quota
from metrics import Cache, counts, digest, num

HOME = Path.home()
STATUSLINE = HOME / ".cache/team-monitor/claude-statusline-input.json"
DEFAULT_ACCOUNTS = {
    "default": {"claude": "~/.claude", "codex": "~/.codex"},
}
PROVIDERS = ("claude", "codex", "agy")
# 後面是改名前的標籤，更新時還在跑的 Worker 仍然用它
WORKER_OWNERS = ("team", "control-plane")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
CODEX_STATUS = re.compile(r"^(?:[\u2800-\u28ff●]|\[ ! \]) ")
CODEX_NAME_LIMIT = 48


def read(path):
    try:
        with path.open() as stream:
            value = json.load(stream)
            return value if isinstance(value, dict) else {}
    except (ValueError, OSError):
        return {}


def accounts():
    return read(HOME / ".config/claude-team/accounts.json") or DEFAULT_ACCOUNTS


def account_label(profile):
    """只有一個帳號時不用標。AGY 沒有分帳號，也不在設定裡。"""
    known = accounts()
    if len(known) < 2 or profile not in known:
        return None
    return known[profile].get("label") or profile


def root(provider, profile):
    directory = accounts()[profile][provider]
    return HOME / directory[2:] if directory.startswith("~/") else Path(directory)


def logs(provider, session="*", profiles=None):
    if session != "*" and not UUID.fullmatch(session):
        return
    if provider == "agy":
        for path in (HOME / ".gemini/antigravity-cli/brain").glob(
            session + "/.system_generated/logs/transcript.jsonl"
        ):
            yield "shared", path.parents[2].name, path
    if provider == "agy":
        return
    known = accounts()
    for profile in known if profiles is None else profiles:
        if profile not in known:
            continue
        base = root(provider, profile)
        if provider == "codex":
            for path in base.glob("sessions/*/*/*/rollout-*-" + session + ".jsonl"):
                yield profile, path.stem[-36:], path
        if provider == "claude":
            for path in base.glob("projects/*/" + session + ".jsonl"):
                yield profile, path.stem, path


def terminals():
    data = read(HOME / ".local/state/herdr-core/default/terminals.json")
    return list(data.get("terminals", {}).values())


def is_worker(t):
    return (t.get("labels") or {}).get("owner") in WORKER_OWNERS


def terminal(address, entries):
    if not re.fullmatch(r"t[a-z0-9]+", address):
        return {}
    live = {x["address"]: x for x in entries if x.get("state") == "live"}
    current = live.get(address, {})
    for _ in range(8):
        if not is_worker(current):
            break
        current = live.get(current.get("parent"), {})
    return current


def provider_of(foreground):
    """原生安裝的 claude 是指向 versions/2.1.x 的連結，程序名稱會是版本號，要改看啟動指令。"""
    argv = foreground.get("argv") or [""]
    names = (foreground.get("name"), Path(argv[0]).name)
    return next((name for name in names if name in PROVIDERS), None)


def resumed(provider, argv):
    """指令裡指定要接回的對話。"""
    for flag, session in zip(argv, argv[1:]):
        if flag in ("--resume", "--session-id", "resume", "-r") and UUID.fullmatch(
            session
        ):
            matches = list(logs(provider, session))
            if len(matches) == 1:
                return matches[0]


def folder_of(path):
    """對話開始時的資料夾，寫在紀錄的前幾行。"""
    with path.open("rb") as stream:
        for _ in range(10):
            try:
                row = json.loads(stream.readline(256000))
            except ValueError:
                return ""
            folder = row.get("cwd") or (row.get("payload") or {}).get("cwd")
            if folder:
                return folder
    return ""


def thread_names(profile):
    """改名會在檔案最後多一行，以最後一筆為準。"""
    names = {}
    try:
        with (root("codex", profile) / "session_index.jsonl").open() as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                    names[row["id"]] = row["thread_name"]
                except (ValueError, KeyError, TypeError):
                    continue
    except OSError:
        pass
    return names


def in_title(name):
    if len(name) <= CODEX_NAME_LIMIT:
        return name
    return name[: CODEX_NAME_LIMIT - 3] + "..."


def titled(title):
    """Codex 的標題用 | 隔開各項，其中一項是對話名稱，最前面可能有狀態符號。"""
    items = f"| {CODEX_STATUS.sub('', title)} |"
    return [
        log
        for profile in accounts()
        for session, name in thread_names(profile).items()
        if name and f"| {in_title(name)} |" in items
        for log in logs("codex", session, (profile,))
    ]


def reported(t):
    """Codex 會把接回目前對話的指令交給 Herdr，讓終端機意外關閉後能接著用。"""
    words = (t.get("resume") or {}).get("words") or {}
    word = words.get(str(t["foreground"]["pid"])) or {}
    return resumed("codex", (word.get("record") or {}).get("argv") or [])


def codex_log(t):
    """標題和 Herdr 的紀錄對不上就不猜。啟動指令換對話後不會變，只在標題沒有反對時採用。"""
    fg = t["foreground"]
    shown = titled(t.get("title") or "")
    current = reported(t)
    if current:
        return current if not shown or current in shown else None
    if len(shown) > 1:
        shown = [log for log in shown if folder_of(log[2]) == fg.get("cwd")] or shown
    started = resumed("codex", fg.get("argv") or [])
    if started and (not shown or started in shown):
        return started
    return shown[0] if len(shown) == 1 else None


def automatic(provider, t):
    if provider == "codex":
        return codex_log(t)
    fg = t["foreground"]
    pid = fg["pid"]
    if provider == "claude":
        matches = []
        for profile in accounts():
            info = read(root(provider, profile) / "sessions" / f"{pid}.json")
            if info.get("pid") == pid and info.get("sessionId"):
                matches.extend(logs(provider, info["sessionId"], (profile,)))
        if len(matches) == 1:
            return matches[0]
    return resumed(provider, fg.get("argv") or [])


def candidates(provider, cwd):
    entries = []
    for profile, session, path in logs(provider):
        if UUID.fullmatch(session):
            try:
                entries.append((path.stat().st_mtime, profile, session, path))
            except OSError:
                continue
    choices = []
    for ts, profile, session, path in sorted(entries, reverse=True)[:60]:
        try:
            folder = folder_of(path)
        except OSError:
            continue
        choices.append(
            dict(
                key=profile + "/" + session,
                accountLabel=account_label(profile),
                label=datetime.fromtimestamp(ts).strftime("%m/%d %H:%M"),
                folder=Path(folder).name,
                match=bool(folder and folder == cwd),
            )
        )
    return sorted(choices, key=lambda c: not c["match"])


def milliseconds(path, value=None):
    if value:
        return int(
            datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000
        )
    return path.stat().st_mtime_ns // 1_000_000


def worker(cache, directory, spec):
    result = read(directory / "result.json")
    turn = read(directory / "turn.json")
    events = directory / "events.ndjson"
    usage = result.get("usage") or {}
    profile, provider, model, role, phase, task, effort = spec
    stats = counts()
    partial = True
    if isinstance(usage.get("input_tokens"), int):
        stats.update(
            input=num(usage["input_tokens"]),
            output=num(usage.get("output_tokens")),
            cacheKnown=False,
        )
        partial = not isinstance(usage.get("output_tokens"), int)
    if turn.get("token"):
        session = (
            turn.get("session") if provider == "claude" else result.get("session_id")
        )
        if not session:
            try:
                session = (directory / "submitted").read_text().strip()
            except OSError:
                session = None
        log = next(logs(provider, session, (profile,)), None) if session else None
        if log:
            state = cache.read(provider, log[2], turn["token"])
            if state["session"]["requests"]:
                stats = state["session"]
                partial = bool(state["malformed"])
            elif state.get("started"):
                stats.update(
                    tools=state["session"]["tools"], kinds=state["session"]["kinds"]
                )
    if events.exists() and not stats["requests"] and not turn.get("token"):
        state = cache.read("events", events)
        for field in ("tools", "kinds"):
            stats[field] = state["session"][field]
        partial |= bool(state["malformed"])
    report = result.get("report") or {}
    status = report.get("status", "failed" if result else "running")
    if status == "done":
        status = report.get("verdict", "done")
    return dict(
        model=model,
        effort=effort,
        role=phase or role,
        task=task,
        runId=directory.name,
        status=status,
        stats=stats,
        partial=partial,
        pending=not result,
        startedAt=milliseconds(directory / "spec.json", result.get("started_at")),
        finishedAt=(
            milliseconds(directory / "result.json", result.get("finished_at"))
            if result
            else None
        ),
    )


def workers(cache, provider, profile, session, links):
    db = cache.db
    db.execute(
        "CREATE TABLE IF NOT EXISTS runs(path TEXT PRIMARY KEY, stamp INTEGER, data TEXT)"
    )
    for path in (HOME / ".local/share/claude-team").glob(
        "*/projects/*/*/runs/*/spec.json"
    ):
        key = digest("v3|" + str(path))
        try:
            stamp = path.stat().st_mtime_ns
        except OSError:
            continue
        row = db.execute(
            "SELECT data FROM runs WHERE path=? AND stamp=?", (key, stamp)
        ).fetchone()
        if row:
            commander, spec = json.loads(row[0])
        else:
            raw = read(path)
            if not raw:
                continue
            team = raw.get("team") or {}
            commander = team.get("commander") or {}
            info = team.get("worker") or {}
            spec = [
                team.get("profile"),
                raw.get("provider"),
                info.get("model"),
                info.get("role"),
                info.get("phase"),
                info.get("task"),
                raw.get("effort"),
            ]
            with db:
                db.execute(
                    "INSERT OR REPLACE INTO runs VALUES (?,?,?)",
                    (key, stamp, json.dumps([commander, spec])),
                )
        if not commander:
            account, source, model, role, _, task, _ = spec
            expected = digest(json.dumps([task, account, role, source, model]))
            if account == profile and task and links.get(path.parent.name) == expected:
                yield path.parents[2], worker(cache, path.parent, spec)
        elif (
            commander.get("sessionId") == session
            and commander.get("profile") == profile
            and commander.get("provider") in (provider, "unknown")
        ):
            yield path.parents[2], worker(cache, path.parent, spec)


def flows(found, session, entries):
    """found 是歸屬這個對話的派工。尚未派出第一個 Worker 的流程只能從 owner 認。"""
    tasks = {}
    for directory, run in found:
        tasks.setdefault(directory, []).append(run)
    for path in (HOME / ".local/share/claude-team").glob("*/projects/*/*/state.json"):
        if not (path.parent / "runs").exists():
            if (read(path).get("workflow") or {}).get("owner") == session:
                tasks[path.parent] = []
    now = int(time.time() * 1000)
    result = []
    for directory, runs in tasks.items():
        path = directory / "state.json"
        state = read(path)
        if state:
            result.append(flow.build(state, runs, entries, now, milliseconds(path)))
    return flow.order(result)


def context_limit(window, known):
    """Claude 回報的百分比以可用上限計算，常比模型容量小。沒有直接提供上限，要從百分比反推。"""
    size = num(window.get("context_window_size"))
    tokens = num(window.get("total_input_tokens"))
    percent = window.get("used_percentage")
    if percent is None:
        return size or known
    if not tokens or not 0 < percent < 100:
        return known
    low, high = (tokens / (percent + margin) * 100 for margin in (0.5, -0.5))
    estimate = tokens / percent * 100
    # 百分比是整數，反推只能得到一個範圍，取範圍內最整的數
    rounded = (round(estimate / step) * step for step in (100_000, 10_000, 1000))
    candidates = (known, size, *rounded)
    return next((n for n in candidates if n and low <= n <= high), round(estimate))


def saved_limit(db, session):
    row = db.execute("SELECT size FROM limits WHERE session=?", (session,)).fetchone()
    return row and row[0]


def context_window(db, session):
    """statusline 只有最後一個寫入的 Session，要記住每個 Session 的上限。"""
    db.execute(
        "CREATE TABLE IF NOT EXISTS limits(session TEXT PRIMARY KEY, size INTEGER)"
    )
    status = read(STATUSLINE)
    writer = status.get("session_id")
    if writer:
        known = saved_limit(db, writer)
        limit = context_limit(status.get("context_window") or {}, known)
        if limit and limit != known:
            with db:
                db.execute(
                    "INSERT OR REPLACE INTO limits VALUES (?,?)", (writer, limit)
                )
    return saved_limit(db, session)


def owners(db, entries):
    """每個主對話 Session 所在的終端機。"""
    found = {}
    for t in entries:
        provider = provider_of(t.get("foreground") or {})
        if t.get("state") != "live" or is_worker(t) or not provider:
            continue
        log = current_log(db, t, provider)
        if log:
            found[log[1]] = t["address"]
    return found


def latest_workflows():
    """同一個對話開了新流程，舊流程就算停著也不必再提醒。"""
    latest = {}
    oldest = time.time() * 1000 - flow.DAY_MS
    for path in (HOME / ".local/share/claude-team").glob("*/projects/*/*/state.json"):
        updated = milliseconds(path)
        if updated < oldest:
            continue
        state = read(path)
        owner = (state.get("workflow") or {}).get("owner")
        if owner and updated > latest.get(owner, (0,))[0]:
            latest[owner] = (updated, path.parent, state)
    return latest


def stalled(db, entries):
    now = int(time.time() * 1000)
    found = {}
    for owner, (updated, directory, state) in latest_workflows().items():
        result = directory / "runs" / str(state.get("runId")) / "result.json"
        delivered = milliseconds(result) if result.exists() else None
        status = flow.stall(state, entries, now, updated, delivered)
        if status:
            found[owner] = dict(
                key=digest(str(directory)),
                task=state["task"],
                phase=flow.stopped_phase(state["workflow"]),
                status=status,
                reason=state["workflow"].get("reason"),
                updatedAt=updated,
            )
    addresses = owners(db, entries) if found else {}
    return [
        dict(entry, terminal=addresses[owner])
        for owner, entry in found.items()
        if owner in addresses
    ]


def collect(cache, provider, log, entries=()):
    profile, session, path = log
    state = cache.read(provider, path)
    state["provider"] = provider
    state["key"] = profile + "/" + session
    state["accountLabel"] = account_label(profile)
    state["partial"] = bool(state.get("partial") or state["malformed"])
    if provider == "claude":
        state["window"] = context_window(cache.db, session)
    found = list(workers(cache, provider, profile, session, state.pop("links", {})))
    runs = sorted((run for _, run in found), key=lambda r: r["runId"], reverse=True)
    total = state["session"].copy()
    total["kinds"] = total["kinds"].copy()
    for run in runs:
        stats = run["stats"]
        for key in ("input", "output", "tools"):
            total[key] += stats[key]
        total["cacheKnown"] &= stats["cacheKnown"] and not run["partial"]
        total["cache"] += stats["cache"]
        for kind, count in stats["kinds"].items():
            total["kinds"][kind] = total["kinds"].get(kind, 0) + count
    state.update(
        team=total,
        workers=runs,
        teamPartial=any(r["partial"] for r in runs),
        flows=flows(found, session, entries),
    )
    return state


def claude_store():
    return HOME / ".cache/team-monitor/claude-usage.json"


def track_claude():
    try:
        directories = [root("claude", profile) for profile in accounts()]
        quota.track_statusline(STATUSLINE, directories, claude_store())
    except (AttributeError, KeyError, TypeError, ValueError, OSError):
        # 少了這筆仍有 .claude.json 可用
        return


def account_quota(provider, profile):
    entry = dict(
        provider=provider,
        account=profile,
        label=account_label(profile),
        at=None,
        windows=[],
        failed=False,
    )
    directory = root(provider, profile)
    try:
        if provider == "claude":
            return dict(entry, **quota.claude(directory, HOME, claude_store()))
        return dict(entry, **quota.codex(directory))
    except (AttributeError, KeyError, TypeError, ValueError, OSError):
        # 紀錄格式沒有公開規格，改版時只讓額度失效，不影響流程與用量
        return dict(entry, failed=True)


def quotas(request, state):
    """目前 Session 的額度每次都給側欄，全部帳號只在打開額度頁時讀。"""
    now = int(time.time() * 1000)
    provider = state["provider"]
    profile = state["key"].split("/")[0]
    everything = bool(request.get("quotas"))
    track_claude()
    agy = (
        quota.agy(
            HOME / ".cache/team-monitor/agy-usage.json",
            HOME,
            now,
            everything,
            bool(request.get("refresh")),
        )
        if everything or provider == "agy"
        else []
    )
    if provider == "agy":
        current = quota.current_agy(agy, state.get("model"))
    else:
        current = account_quota(provider, profile)
    result = dict(quota=current)
    if everything:
        result["quotas"] = quota.settle(
            [account_quota(p, a) for p in ("claude", "codex") for a in accounts()]
            + agy,
            now,
        )
    if current:
        quota.settle([current], now)
    return result


def remembered(db, account):
    """設定裡出現過的外掛和 MCP 名稱，移除之後才認得出來。"""
    db.execute(
        "CREATE TABLE IF NOT EXISTS configured("
        "account TEXT, kind TEXT, name TEXT, PRIMARY KEY(account, kind, name))"
    )

    def remember(kind, names):
        known = {
            row[0]
            for row in db.execute(
                "SELECT name FROM configured WHERE account=? AND kind=?",
                (account, kind),
            )
        }
        fresh = [(account, kind, name) for name in names if name not in known]
        if fresh:
            with db:
                db.executemany("INSERT OR IGNORE INTO configured VALUES (?,?,?)", fresh)
        return known | set(names)

    return remember


def place_of(provider, profile, t):
    fg = t["foreground"]
    directory = HOME / ".gemini" if provider == "agy" else root(provider, profile)
    started = None
    if provider == "claude":
        started = read(directory / "sessions" / f"{fg['pid']}.json").get("startedAt")
    return environment.Place(
        provider, directory, HOME, fg.get("cwd"), fg.get("argv") or [], started
    )


RESUME = {
    "claude": ("CLAUDE_CONFIG_DIR", ".claude", ["claude", "--resume"]),
    "codex": ("CODEX_HOME", ".codex", ["codex", "resume"]),
    "agy": (None, ".gemini", ["agy", "--conversation"]),
}


def conversation_of(place, session, path):
    """換一個終端機或交給別的 agent 時，找得到同一段對話要用的資訊。"""
    folder = folder_of(path) or str(place.cwd)
    variable, usual, command = RESUME[place.provider]
    resume = shlex.join([*command, session])
    if place.root != HOME / usual:
        resume = f"{variable}={shlex.quote(str(place.root))} {resume}"
    return dict(
        id=session,
        folder=folder,
        file=str(path),
        resume=f"cd {shlex.quote(folder)} && {resume}",
    )


def environment_of(db, record, place, account, everything):
    """側欄只要知道有沒有不一樣，完整內容打開環境頁才給。"""
    try:
        page = environment.page(record, place, remembered(db, account))
    except (AttributeError, KeyError, TypeError, ValueError, OSError):
        # 設定檔和紀錄格式沒有公開規格，改版時只讓環境頁失效
        page = dict(status="failed", rules=None, changes=[])
    result = dict(drift=environment.outdated(page))
    return dict(result, environment=page) if everything else result


def details(cache, provider, log, place, request):
    """規則全文和 skill 說明不進快取，點開時回頭讀紀錄。"""
    record = cache.read(provider, log[2]).get("environment") or {}
    try:
        if request["action"] == "skills":
            notes = environment.skill_notes(record, place, log[2])
            return dict(status="notes", notes=notes)
        text = environment.rule_text(
            record, place, log[2], request.get("scope"), request.get("path")
        )
        return dict(status="rule", text=text)
    except (AttributeError, KeyError, StopIteration, TypeError, ValueError, OSError):
        return dict(status="changed")


def binding_id(t, provider):
    pid = t["foreground"]["pid"]
    return digest(str((t["address"], t["created_ms"], provider, pid)))


def current_log(db, t, provider):
    """手動綁定優先，否則從程序找出正在使用的 Session。"""
    db.execute(
        "CREATE TABLE IF NOT EXISTS bindings(id TEXT PRIMARY KEY, selection TEXT)"
    )
    saved = db.execute(
        "SELECT selection FROM bindings WHERE id=?", (binding_id(t, provider),)
    ).fetchone()
    if saved and saved[0]:
        profile, session = saved[0].split("/")
        return next(logs(provider, session, (profile,)), None)
    return automatic(provider, t)


def respond(cache, request):
    entries = terminals()
    if request.get("action") == "stalled":
        return dict(status="ready", flows=stalled(cache.db, entries))
    t = terminal(request.get("terminal", ""), entries)
    fg = t.get("foreground") or {}
    provider = provider_of(fg)
    if not fg.get("pid") or not provider:
        return {"status": "inactive"}
    identity = binding_id(t, provider)
    db = cache.db
    log = current_log(db, t, provider)
    action = request.get("action")
    if action == "list":
        return dict(
            status="choose",
            identity=identity,
            provider=provider,
            choices=candidates(provider, fg.get("cwd")),
        )
    if action in ("bind", "reset"):
        if identity != request.get("identity"):
            return {"status": "changed"}
        selection = request.get("key", "")
        if action == "bind" and selection not in [
            c["key"] for c in candidates(provider, fg.get("cwd"))
        ]:
            return {"status": "changed"}
        with db:
            db.execute(
                "INSERT OR REPLACE INTO bindings VALUES (?,?)",
                (identity, selection if action == "bind" else ""),
            )
        return {"status": "saved"}
    if not log:
        return dict(status="unbound", provider=provider)
    place = place_of(provider, log[0], t)
    if action in ("rule", "skills"):
        return details(cache, provider, log, place, request)
    state = collect(cache, provider, log, entries)
    record = state.pop("environment", None)
    account = provider + "/" + log[0]
    everything = bool(request.get("environment"))
    result = dict(
        status="ready",
        **state,
        **quotas(request, state),
        **environment_of(db, record, place, account, everything),
    )
    if everything:
        result["environment"]["conversation"] = conversation_of(place, *log[1:])
    return result


if __name__ == "__main__":
    os.umask(0o077)
    print(
        json.dumps(
            respond(Cache(HOME / ".cache/team-monitor"), json.loads(sys.argv[1]))
        )
    )
