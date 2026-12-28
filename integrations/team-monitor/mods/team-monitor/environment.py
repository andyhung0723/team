"""對話載入了什麼，以對話自己的紀錄為準，設定檔只用來比對。

解析時只留名稱、指紋和紀錄位置，規則全文與 skill 說明點開才回頭讀那一行。
"""

from datetime import datetime
import hashlib
import json
from pathlib import Path
import re

MCP_TOOL = re.compile(r"mcp__(.+?)__(.+)")
SIGN_IN = {"authenticate", "complete_authentication"}
PROJECT_DOC = "--- project-doc ---"
RULE_FILES = ("AGENTS.md", "GEMINI.md")
SCOPE_ORDER = ("user", "project", "folder", "memory")
SCOPES = {"User": "user", "Project": "project", "Local": "project", "AutoMem": "memory"}
CLAUDE_AI = ("claude_ai_", "anthropic-skills")
CHATGPT = "codex_apps__"
CODEX_SKILL = re.compile(r"- (?P<name>\S+): ?(?P<note>.*?) ?\(file: (?P<file>.+)\)")
CODEX_ROOT = re.compile(r"- `(\w+)` = `(.+)`")
CONFIG_TABLE = re.compile(
    r"""\[(mcp_servers|plugins)\.(?:"([^"]+)"|'([^']+)'|([\w-]+))\]"""
)
# 用這些參數啟動的對話有自己的設定，重開也不會變成帳號的設定
OWN_SETTINGS = {
    "--bare",
    "--mcp-config",
    "--plugin-dir",
    "--setting-sources",
    "--settings",
    "--strict-mcp-config",
}
# 只給人手動叫用的 skill 不會出現在載入紀錄
MANUAL_SKILL = re.compile(r"(?m)^disable-model-invocation:\s*true\b")
MANUAL_POLICY = re.compile(r"(?m)^\s*allow_implicit_invocation:\s*false\b")
SOURCES = ("settings", "plugin", "claudeai", "chatgpt", "builtin")


def read(path):
    try:
        value = json.loads(path.read_text())
        return value if isinstance(value, dict) else {}
    except (ValueError, OSError):
        return {}


def table(value):
    return value if isinstance(value, dict) else {}


def text_of(path):
    try:
        return path.read_text()
    except (ValueError, OSError):
        return None


def fingerprint(text):
    return hashlib.sha256(text.strip().encode()).hexdigest()


def describe(text, source=None):
    """行數照載入的內容，指紋照磁碟上的原文。"""
    printed = fingerprint(text if source is None else source)
    return dict(lines=len(text.strip().splitlines()), print=printed)


def server_key(name):
    """工具名稱裡的 server 只留英數、底線和連字號。"""
    return re.sub(r"[^A-Za-z0-9_-]", "_", name)


def codex_key(name):
    return re.sub(r"\W", "_", name)


# ── 解析對話紀錄 ──


def ingest(state, provider, row, position):
    """紀錄格式沒有公開規格，讀不懂時只影響環境頁，不讓用量變成部分統計。"""
    try:
        if provider == "claude":
            claude_row(state, row, position)
        elif provider == "codex" and row.get("type") == "world_state":
            world_state(state, row["payload"], position)
    except (AttributeError, KeyError, TypeError, ValueError):
        state.setdefault("environment", {})["unreadable"] = True


def claude_row(state, row, position):
    if row.get("isSidechain"):
        return
    if row.get("subtype") == "compact_boundary":
        env = state.get("environment")
        if env:
            # 壓縮後會重新整份記錄，第一筆要取代舊的
            env["renew"] = ["tools", "connected"]
            if "rules" in env:
                env["rules"] = [r for r in env["rules"] if r["scope"] != "folder"]
        return
    entry = row.get("attachment")
    record = entry and CLAUDE_RECORDS.get(entry.get("type"))
    if record:
        record(state.setdefault("environment", {}), entry, row, position)


def renewed(env, field):
    if field in env.get("renew", ()):
        env["renew"].remove(field)
        env[field] = []
    return env.setdefault(field, [])


def merge(items, added, removed=()):
    dropped = set(removed)
    kept = [x for x in items if x not in dropped]
    return kept + [x for x in added if x not in set(kept)]


def add_rule(env, path, scope, position, text, source=None):
    rules = [r for r in env.get("rules", []) if r["path"] != path]
    env["rules"] = rules + [
        dict(path=path, scope=scope, at=position, **describe(text, source))
    ]


def instructions(env, entry, _, position):
    """帶 changed 的只有改過的檔案，沒帶的是整份。"""
    if not entry.get("changed"):
        env["rules"] = [r for r in env.get("rules", []) if r["scope"] == "folder"]
    for file in entry["files"]:
        scope = SCOPES.get(file["type"], "project")
        add_rule(env, file["path"], scope, position, file["content"])


def folder_rule(env, entry, _, position):
    """碰到子目錄的檔案時才載入的規則，載入時會去掉開頭的設定。"""
    content = entry["content"]
    text, source = content["content"], content.get("rawContent")
    add_rule(env, content["path"], "folder", position, text, source)


def skill_listing(env, entry, row, position):
    if entry["isInitial"] or "skills" not in env:
        env.update(skills=[], notes=[], listedAt=milliseconds(row["timestamp"]))
    env["skills"] = merge(env["skills"], entry["names"])
    env["notes"].append(position)


def deferred_tools(env, entry, *_):
    added = [name for name in entry["addedNames"] if name.startswith("mcp__")]
    if entry["addedNames"]:
        renewed(env, "tools")
    env["tools"] = merge(env.get("tools", []), added, entry["removedNames"])
    for field, key in (
        ("failed", "failedMcpServers"),
        ("pending", "pendingMcpServers"),
    ):
        if entry.get(key) is not None:
            env[field] = [table(x).get("name") or str(x) for x in entry[key]]


def leading_tools(env, entry, *_):
    names = entry.get("leadingTools") or []
    env["leading"] = [name for name in names if name.startswith("mcp__")]


def server_notes(env, entry, *_):
    connected = renewed(env, "connected")
    env["connected"] = merge(connected, entry["addedNames"], entry["removedNames"])


CLAUDE_RECORDS = {
    "instructions": instructions,
    "nested_memory": folder_rule,
    "skill_listing": skill_listing,
    "deferred_tools_delta": deferred_tools,
    "prompt_snapshot": leading_tools,
    "mcp_instructions_delta": server_notes,
}


def world_state(state, payload, position):
    """full 是整份，其他是和前一份的差異。"""
    if payload.get("full"):
        state["environment"] = {}
    world = payload["state"]
    env = state.setdefault("environment", {})
    if world.get("agents_md"):
        env["rules"] = [
            dict(scope=scope, folder=folder, at=position, **describe(text))
            for scope, folder, text in codex_rules(world["agents_md"])
        ]
    if world.get("host_skills"):
        env["skills"] = [
            [name, origin] for name, origin, *_ in codex_skills(world["host_skills"])
        ]
        env["notes"] = [position]
    if world.get("tools"):
        changed = world["tools"]
        gone = [name for name, value in changed.items() if value is None]
        added = [name for name in changed if name.startswith("mcp__")]
        env["tools"] = merge(env.get("tools", []), added, gone)


def codex_rules(entry):
    """全域和專案的規則接成一段文字，中間以一行標記隔開。"""
    text = entry.get("text") or ""
    folder = entry.get("directory")
    overall, marker, project = text.partition(PROJECT_DOC)
    if folder and not marker:
        overall, project = "", text
    found = (("user", None, overall), ("project", folder, project))
    return [(s, f, t.strip()) for s, f, t in found if t.strip()]


def codex_skills(entry):
    lines = entry["body"].splitlines()
    roots = dict(m.groups() for m in map(CODEX_ROOT.match, lines) if m)
    for found in filter(None, map(CODEX_SKILL.match, lines)):
        alias, _, rest = found["file"].partition("/")
        path = roots.get(alias, alias) + "/" + rest
        if "/skills/.system/" in path:
            origin = "builtin"
        else:
            origin = "plugin" if "/plugins/" in path else "own"
        yield found["name"], origin, found["note"], path


def milliseconds(value):
    return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)


# ── 目前的設定 ──


class Place:
    """這段對話所屬的帳號目錄、專案資料夾和啟動方式。"""

    def __init__(self, provider, root, home, cwd, argv=(), started=None):
        self.provider = provider
        self.root = root
        self.home = home
        self.cwd = Path(cwd or home)
        self.isolated = provider == "claude" and any(
            flag.partition("=")[0] in OWN_SETTINGS for flag in argv
        )
        self.started = started

    def folders(self):
        """專案根目錄到目前資料夾。"""
        found = []
        for folder in (self.cwd, *self.cwd.parents):
            if folder in (self.home, folder.parent):
                break
            found.insert(0, folder)
            if (folder / ".git").exists():
                return found
        return [self.cwd]


def claude_settings(place):
    paths = [place.root / ".claude.json"]
    if place.root == place.home / ".claude":
        paths.append(place.home / ".claude.json")
    existing = [path for path in paths if path.exists()]
    newest = max(existing, key=lambda path: path.stat().st_mtime, default=paths[0])
    account = read(newest)
    project = table(table(account.get("projects")).get(str(place.cwd)))
    shared = table(read(place.cwd / ".mcp.json").get("mcpServers"))
    approved = project.get("enabledMcpjsonServers") or []
    servers = [
        *table(account.get("mcpServers")),
        *table(project.get("mcpServers")),
        *(name for name in shared if name in approved),
    ]
    off = project.get("disabledMcpServers") or []
    enabled = {}
    for path in (
        place.root / "settings.json",
        place.cwd / ".claude/settings.json",
        place.cwd / ".claude/settings.local.json",
    ):
        enabled.update(table(read(path).get("enabledPlugins")))
    installed = table(
        read(place.root / "plugins/installed_plugins.json").get("plugins")
    )
    return dict(
        servers=[name for name in servers if name not in off],
        plugins={
            key.partition("@")[0]: claude_ships(installed.get(key))
            for key, on in enabled.items()
            if on
        },
    )


def claude_ships(installs):
    """外掛附了哪些看得出有沒有載入的東西。"""
    folders = [Path(table(x).get("installPath") or "/nowhere") for x in installs or []]
    manifests = [read(folder / ".claude-plugin/plugin.json") for folder in folders]
    files = (
        file
        for folder in folders
        for pattern in ("skills/*/SKILL.md", "commands/**/*.md")
        for file in folder.glob(pattern)
    )
    return dict(
        skills=any(m.get("skills") or m.get("commands") for m in manifests)
        or any(not MANUAL_SKILL.search(text_of(file) or "") for file in files),
        servers=any(m.get("mcpServers") for m in manifests)
        or any((folder / ".mcp.json").exists() for folder in folders),
    )


def codex_settings(place):
    """Python 3.9 沒有 tomllib，只取表格名稱和 enabled，不碰指令與金鑰。"""
    found = dict(mcp_servers={}, plugins={})
    current = None
    for line in (text_of(place.root / "config.toml") or "").splitlines():
        line = line.strip()
        if line.startswith("["):
            name = CONFIG_TABLE.match(line)
            current = name and (name[1], name[2] or name[3] or name[4])
            if current:
                found[current[0]][current[1]] = True
        elif current and re.match(r"enabled\s*=\s*false\b", line):
            found[current[0]][current[1]] = False
    return dict(
        servers=[name for name, on in found["mcp_servers"].items() if on],
        plugins={
            key.partition("@")[0]: codex_ships(place.root, key)
            for key, on in found["plugins"].items()
            if on
        },
    )


def codex_ships(root, key):
    """Codex 的工具名稱不帶外掛名稱，附的 MCP 看不出來源。"""
    name, _, market = key.partition("@")
    skills = (root / "plugins/cache" / market / name).glob("*/skills/*/SKILL.md")
    policies = (text_of(file.parent / "agents/openai.yaml") for file in skills)
    return dict(
        skills=any(not MANUAL_POLICY.search(text or "") for text in policies),
        servers=False,
    )


# ── 整理成頁面 ──


def page(env, place, remember):
    """remember 記下設定裡出現過的名稱，之後才分得出是移除的還是內建的。"""
    if place.provider == "agy":
        return agy_page(place)
    env = env or {}
    recorded = [k for k in ("rules", "skills", "tools", "connected") if k in env]
    result = dict(
        status="recorded" if recorded else "missing",
        isolated=place.isolated,
        unreadable=bool(env.get("unreadable")),
        rules=None,
        skills=None,
        servers=None,
        plugins=[],
        changes=[],
    )
    if not recorded:
        return result
    claude = place.provider == "claude"
    settings = claude_settings(place) if claude else codex_settings(place)
    once = {kind: remember(kind, settings[kind]) for kind in ("servers", "plugins")}
    if claude:
        # 移除後檔案還會留著。Codex 的這個目錄也放雲端外掛，不能這樣認
        once["plugins"] |= {p.name for p in place.root.glob("plugins/cache/*/*")}
    if "rules" in env:
        rules = sorted(env["rules"], key=lambda r: SCOPE_ORDER.index(r["scope"]))
        result["rules"] = [rule_state(rule, place) for rule in rules]
    skills = None
    if "skills" in env:
        skills = claude_origins(env, place, settings, once) if claude else env["skills"]
        groups = dict(own=[], plugin=[], claudeai=[], builtin=[])
        for name, origin in skills:
            groups[origin].append(name)
        result["skills"] = {key: sorted(names) for key, names in groups.items()}
    servers = None
    if "tools" in env:
        servers = (
            claude_servers(env, settings) if claude else codex_servers(env, settings)
        )
        if place.isolated:
            servers = [s for s in servers if s["status"] != "unloaded"]
        servers.sort(key=server_order)
        result["servers"] = servers
    loaded = loaded_plugins(skills, servers, settings["plugins"], once["plugins"])
    result["plugins"] = plugin_list(loaded, settings["plugins"], place)
    if not place.isolated:
        result["changes"] = sorted(
            [
                *plugin_changes(loaded, settings["plugins"], once["plugins"], result),
                *server_changes(servers or [], settings["servers"], once["servers"]),
            ],
            key=lambda change: (change["kind"] != "plugin", change["name"]),
        )
    return result


def outdated(result):
    """左下角要不要提醒。記憶檔由 Claude 自己改寫，不算。"""
    stale = [
        r for r in result.get("rules") or [] if r["state"] in ("changed", "missing")
    ]
    return result["status"] == "recorded" and bool(stale or result["changes"])


def rule_state(rule, place):
    paths = [Path(rule["path"])] if "path" in rule else codex_files(rule, place)
    texts = [text for text in map(text_of, paths) if text is not None]
    if rule["scope"] == "memory" or not paths:
        state = "same"
    elif not texts:
        state = "missing"
    else:
        joined = "\n\n".join(text.strip() for text in texts)
        state = "same" if fingerprint(joined) == rule["print"] else "changed"
    path = paths[-1] if paths else None
    return dict(
        name=path.name if path else RULE_FILES[0],
        path=str(path) if path else None,
        scope=rule["scope"],
        lines=rule["lines"],
        state=state,
    )


def codex_files(rule, place):
    """Codex 只記錄接好的文字，檔案要自己找。資料夾已經不在就沒有東西可比。"""
    if rule["scope"] == "user":
        return codex_rule_file(place.root) or [place.root / RULE_FILES[0]]
    folder = Path(rule["folder"] or place.cwd)
    folders = Place("codex", place.root, place.home, folder).folders()
    return [path for f in folders for path in codex_rule_file(f)]


def codex_rule_file(folder):
    names = ("AGENTS.override.md", RULE_FILES[0])
    return [folder / name for name in names if (folder / name).exists()][:1]


def claude_origins(env, place, settings, once):
    """接回對話只會補新的 skill，不會說少了哪些，所以重開前就移除的外掛要自己扣掉。"""
    reopened = place.started and env["listedAt"] < place.started
    gone = once["plugins"] - set(settings["plugins"]) if reopened else ()
    folders = [place.root, *(f / ".claude" for f in place.folders())]
    found = []
    for name in env["skills"]:
        prefix, colon, _ = name.partition(":")
        file = name.replace(":", "/")
        if any(
            (folder / kind).exists()
            for folder in folders
            for kind in (f"skills/{file}", f"commands/{file}.md")
        ):
            origin = "own"
        elif name.startswith(CLAUDE_AI):
            origin = "claudeai"
        elif "/" in prefix:
            origin = "own"
        else:
            origin = "plugin" if colon else "builtin"
        if origin != "plugin" or prefix not in gone:
            found.append((name, origin))
    return found


def claude_servers(env, settings):
    tools = {}
    for name in merge(env["tools"], env.get("leading", [])):
        found = MCP_TOOL.fullmatch(name)
        if found:
            tools.setdefault(found[1], set()).add(found[2])
    listed = {server_key(name): name for name in settings["servers"]}
    names = {
        server_key(name): name
        for field in ("connected", "pending", "failed")
        for name in env.get(field, [])
    }
    hosted = {
        skill.partition(":")[0]
        for skill in env.get("skills", [])
        if skill.startswith(("claude_ai_", "plugin_"))
    }
    failed, pending = (
        set(map(server_key, env.get(field, []))) for field in ("failed", "pending")
    )
    result = []
    for key in {*tools, *listed, *names, *hosted}:
        have = tools.get(key)
        if have:
            status = "signin" if have <= SIGN_IN else "ready"
        elif key in failed or key in pending:
            status = "failed" if key in failed else "pending"
        else:
            status = "ready" if key in names or key in hosted else "unloaded"
        name, source, plugin = server_name(key, listed, names)
        count = len(have) if have and status == "ready" else None
        result.append(
            dict(name=name, source=source, status=status, tools=count, plugin=plugin)
        )
    return result


def server_name(key, listed, names):
    if key in listed:
        return listed[key], "settings", None
    if key.startswith("claude_ai_"):
        name = names.get(key, "").partition(" ")[2]
        return name or key[len("claude_ai_") :].replace("_", " "), "claudeai", None
    if key.startswith("plugin_"):
        plugin, _, server = key[len("plugin_") :].partition("_")
        return server or plugin, "plugin", plugin
    return names.get(key, key), "builtin", None


def codex_servers(env, settings):
    listed = {codex_key(name): name for name in settings["servers"]}
    keys = [name[len("mcp__") :] for name in env["tools"]]
    result = []
    for key in {*keys, *listed}:
        source = "settings" if key in listed else "builtin"
        name = listed.get(key, key)
        if key.startswith(CHATGPT):
            name, source = key[len(CHATGPT) :].replace("_", " "), "chatgpt"
        status = "ready" if key in keys else "unloaded"
        result.append(
            dict(name=name, source=source, status=status, tools=None, plugin=None)
        )
    return result


def server_order(server):
    return (
        server["status"] != "failed",
        SOURCES.index(server["source"]),
        server["status"] == "signin",
        server["name"].lower(),
    )


def loaded_plugins(skills, servers, enabled, once):
    """外掛沒有自己的載入紀錄，從它帶進來的 skill 和 MCP 認。"""
    loaded = {}
    for name, origin in skills or []:
        if origin == "plugin":
            prefix = name.partition(":")[0]
            if prefix.startswith("plugin_"):
                prefix = prefix[len("plugin_") :].partition("_")[0]
            loaded.setdefault(prefix, dict(skills=0, servers=0))["skills"] += 1
    for server in servers or []:
        if server["plugin"]:
            entry = loaded.setdefault(server["plugin"], dict(skills=0, servers=0))
            entry["servers"] += 1
    return loaded


def plugin_list(loaded, enabled, place):
    silent = (
        []
        if place.isolated
        else [n for n, ships in enabled.items() if not any(ships.values())]
    )
    entries = [dict(name=n, silent=False, **counts) for n, counts in loaded.items()]
    entries += [
        dict(name=n, silent=True, skills=0, servers=0)
        for n in silent
        if n not in loaded
    ]
    return sorted(entries, key=lambda entry: entry["name"])


def plugin_changes(loaded, enabled, once, known):
    for name in loaded:
        if name not in enabled and name in once:
            yield dict(name=name, kind="plugin", state="removed")
    for name, ships in enabled.items():
        visible = any(ships[kind] and known[kind] is not None for kind in ships)
        if visible and name not in loaded:
            yield dict(name=name, kind="plugin", state="added")


def server_changes(servers, listed, once):
    for server in servers:
        if server["status"] == "unloaded":
            yield dict(name=server["name"], kind="mcp", state="added")
        if server["source"] == "builtin" and server["name"] in once:
            yield dict(name=server["name"], kind="mcp", state="removed")


# ── AGY 沒有載入紀錄，只列設定檔 ──


def agy_rules(place):
    paths = [("user", place.home / ".gemini" / name) for name in RULE_FILES]
    paths += [("project", f / name) for f in place.folders() for name in RULE_FILES]
    return [(scope, path) for scope, path in paths if path.is_file()]


def agy_skills(place):
    own = [place.home / ".gemini/config/skills"]
    own += [folder / ".agents/skills" for folder in place.folders()]
    builtin = [place.home / ".gemini/antigravity-cli/builtin/skills"]
    return {
        origin: {p.parent.name: p for f in folders for p in f.glob("*/SKILL.md")}
        for origin, folders in (("own", own), ("builtin", builtin))
    }


def agy_page(place):
    skills = {origin: sorted(found) for origin, found in agy_skills(place).items()}
    configs = [place.home / ".gemini/config", *(f / ".agents" for f in place.folders())]
    servers = {
        name
        for c in configs
        for name in table(read(c / "mcp_config.json").get("mcpServers"))
    }
    return dict(
        status="settings",
        isolated=False,
        unreadable=False,
        rules=[
            dict(
                name=path.name,
                path=str(path),
                scope=scope,
                lines=describe(text_of(path) or "")["lines"],
                state=None,
            )
            for scope, path in agy_rules(place)
        ],
        skills=dict(
            own=skills["own"], plugin=[], claudeai=[], builtin=skills["builtin"]
        ),
        servers=[
            dict(name=n, source="settings", status=None, tools=None, plugin=None)
            for n in sorted(servers)
        ],
        plugins=[],
        changes=[],
    )


# ── 點開才讀 ──


def entry_at(path, position):
    with path.open("rb") as stream:
        stream.seek(position)
        return json.loads(stream.readline())


def rule_text(env, place, path, scope, wanted):
    """回傳對話載入的那一版，不是磁碟上現在的內容。"""
    if place.provider == "agy":
        files = [str(file) for _, file in agy_rules(place)]
        return Path(files[files.index(wanted)]).read_text()
    if place.provider == "codex":
        rule = next(r for r in env["rules"] if r["scope"] == scope)
        entry = entry_at(path, rule["at"])["payload"]["state"]["agents_md"]
        return next(text for kind, _, text in codex_rules(entry) if kind == scope)
    rule = next(r for r in env["rules"] if r["path"] == wanted)
    entry = entry_at(path, rule["at"])["attachment"]
    files = entry.get("files") or [entry["content"]]
    return next(file["content"] for file in files if file["path"] == wanted)


def skill_notes(env, place, path):
    if place.provider == "agy":
        return {
            name: front_matter_note(text_of(file) or "")
            for found in agy_skills(place).values()
            for name, file in found.items()
        }
    notes = {}
    for position in env.get("notes", []):
        row = entry_at(path, position)
        if place.provider == "codex":
            # skill 很多時 Codex 只載入名稱，說明要從檔案補
            for name, _, note, file in codex_skills(
                row["payload"]["state"]["host_skills"]
            ):
                notes[name] = note or front_matter_note(text_of(Path(file)) or "")
        else:
            notes.update(listed_notes(row["attachment"]))
    return notes


def listed_notes(entry):
    """每個 skill 一段，說明可能有好幾行。"""
    notes = {}
    names = sorted(entry["names"], key=len, reverse=True)
    current = None
    for line in entry["content"].splitlines():
        head = line[2:] if line.startswith("- ") else ""
        name = next(
            (n for n in names if re.match(re.escape(n) + r"(?=:|\s|$)", head)), None
        )
        if name and name not in notes:
            current = name
            notes[name] = [head[len(name) :].lstrip(": ")]
        elif current:
            notes[current].append(line.strip())
    return {name: "\n".join(lines).strip() for name, lines in notes.items()}


def front_matter_note(text):
    found = re.search(r"(?ms)\A---\n.*?^description:[ >|-]*(.*?)(?=^\S|\Z)", text)
    return " ".join(found[1].split()) if found else ""
