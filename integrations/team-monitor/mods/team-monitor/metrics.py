"""Incremental local transcript counters. Never store messages, commands or tool output."""

import hashlib
import json
import os
import re
from pathlib import Path
import sqlite3

import environment

# Claude 自己寫進紀錄的 user 訊息，不是使用者說的話
NOT_SPOKEN = ("<task-notification>", "<command-name>", "<local-command-")
AGY_EFFORT = re.compile(r"-(low|medium|high|xhigh|max)$")


def counts():
    return dict(
        input=0,
        output=0,
        cache=0,
        cacheKnown=True,
        reasoning=0,
        requests=0,
        tools=0,
        kinds={},
    )


def tool_kind(name):
    name = str(name).lower()
    if name.startswith("mcp"):
        return "MCP"
    if name in ("bash", "shell", "commandexecution", "run_command", "exec_command"):
        return "Shell"
    if name in ("read", "view_file", "read_file"):
        return "Read"
    if name in ("grep", "glob", "find_by_name", "grep_search"):
        return "Search"
    if name in ("edit", "write", "filechange", "replace_file_content"):
        return "Edit"
    return "Other"


def num(value):
    return value if type(value) is int and value >= 0 else 0


def add_tool(state, name):
    kind = tool_kind(name)
    for key in ("session", "turn"):
        target = state[key]
        target["tools"] += 1
        target["kinds"][kind] = target["kinds"].get(kind, 0) + 1


def add_request(state, usage, provider, model, effort=None):
    if not isinstance(usage, dict) or not isinstance(usage.get("input_tokens"), int):
        return
    incoming = num(usage["input_tokens"])
    cached = usage.get(
        "cached_input_tokens" if provider == "codex" else "cache_read_input_tokens"
    )
    outgoing = num(usage.get("output_tokens"))
    if provider == "claude":
        incoming += num(cached) + num(usage.get("cache_creation_input_tokens"))
    if provider == "agy":
        cached = usage.get("cache_read_tokens")
        incoming += num(cached)
        outgoing += num(usage.get("thinking_tokens"))
    if not incoming and not outgoing:
        return
    for key in ("session", "turn"):
        target = state[key]
        target["requests"] += 1
        target["input"] += incoming
        target["output"] += outgoing
        target["cache"] += num(cached)
        target["cacheKnown"] &= isinstance(cached, int)
        target["reasoning"] += num(usage.get("reasoning_output_tokens"))
    state["context"] = incoming
    if isinstance(model, str):
        state["model"] = model[:80]
        state["effort"] = effort if isinstance(effort, str) else None


def turn(state, identity):
    if identity and identity != state.get("turnId"):
        state["turnId"] = identity
        state["turn"] = counts()


def codex(state, row, unique):
    p = row.get("payload") or {}
    kind = p.get("type")
    if row.get("type") == "token_usage_record":
        if unique("request", p.get("response_id")):
            turn(state, p.get("turn_id"))
            add_request(
                state, p.get("usage"), "codex", p.get("model"), state.get("turnEffort")
            )
    elif row.get("type") == "turn_context":
        state["turnEffort"] = p.get("effort")
    elif row.get("type") == "event_msg":
        if kind == "task_started":
            turn(state, p.get("turn_id"))
            state["window"] = num(p.get("model_context_window")) or state.get("window")
        elif kind == "token_count":
            info = p.get("info") or {}
            state["window"] = num(info.get("model_context_window")) or state.get(
                "window"
            )
            # Older rollouts only expose cumulative usage. Never sum the snapshots.
            total = info.get("total_token_usage") or {}
            if not state["session"]["requests"] and total.get("total_tokens"):
                state["legacy"] = {
                    k: num(total.get(k))
                    for k in ("input_tokens", "output_tokens", "cached_input_tokens")
                }
                state["context"] = num(
                    (info.get("last_token_usage") or {}).get("input_tokens")
                )
        elif kind == "item_completed":
            item = p.get("item") or {}
            if item.get("type") in (
                "CommandExecution",
                "McpToolCall",
                "FileChange",
                "WebSearch",
                "ImageView",
            ) and unique("tool", item.get("id")):
                add_tool(state, item["type"])


def record_run(state, output):
    if not isinstance(output, str) or '"runId"' not in output:
        return
    text = re.sub(r"(?m)^ *[0-9]+\t", "", output)
    start = text.find("{")
    if start < 0:
        return
    try:
        obj, _ = json.JSONDecoder().raw_decode(text[start:])
    except ValueError:
        return
    if not isinstance(obj, dict) or not re.fullmatch(
        r"run-\d{8}-\d{6}-[a-f0-9]{4}", str(obj.get("runId"))
    ):
        return
    if obj.get("terminalName") and obj.get("outcome") in (
        "done",
        "needs_decision",
        "failed",
    ):
        state.setdefault("links", {})[obj["runId"]] = digest(
            json.dumps(
                [obj.get(k) for k in ("task", "profile", "role", "provider", "alias")]
            )
        )


def claude(state, row, unique, marker):
    if row.get("isSidechain") or row.get("isCompactSummary"):
        return
    message = row.get("message") or {}
    content = message.get("content")
    if row.get("type") == "user" and not row.get("isMeta"):
        if isinstance(content, list):
            if any(part.get("type") == "tool_result" for part in content):
                if not marker:
                    for part in content:
                        if part.get("type") == "tool_result":
                            record_run(state, part.get("content"))
                return
            content = "".join(part.get("text", "") for part in content)
        if not isinstance(content, str) or content.strip().startswith(NOT_SPOKEN):
            return
        if marker:
            if state.get("started"):
                state["ended"] = True
            elif re.fullmatch(r"Team [a-z0-9-]+ " + re.escape(marker), content.strip()):
                state["started"] = True
        turn(state, row.get("turnPromptId") or row.get("promptId") or row.get("uuid"))
    if row.get("type") != "assistant" or row.get("isApiErrorMessage"):
        return
    if marker and (not state.get("started") or state.get("ended")):
        return
    if message.get("usage") and unique(
        "request", message.get("id") or row.get("requestId")
    ):
        add_request(
            state,
            message["usage"],
            "claude",
            message.get("model"),
            row.get("effort"),
        )
    if isinstance(content, list):
        for part in content:
            if part.get("type") == "tool_use" and unique("tool", part.get("id")):
                add_tool(state, part.get("name"))


def ingest(provider, state, row, unique, marker):
    if marker and provider in ("codex", "agy"):
        payload = row.get("payload") or {}
        if (
            provider == "codex"
            and row.get("type") == "response_item"
            and payload.get("role") == "user"
        ):
            texts = [
                x.get("text", "")
                for x in payload.get("content", [])
                if isinstance(x, dict)
            ]
        elif provider == "agy" and row.get("type") == "USER_INPUT":
            texts = [re.sub(r"^<USER_REQUEST>\s*", "", row.get("content", ""))]
        else:
            texts = []
        if state.get("started") and (
            row.get("type") == "USER_INPUT"
            or (
                row.get("type") == "event_msg"
                and payload.get("type")
                in ("task_complete", "task_started", "task_aborted")
            )
        ):
            state["ended"] = True
        if any(
            re.match(r"Team [a-z0-9-]+ " + re.escape(marker) + r"\n", text)
            for text in texts
        ):
            state["started"] = True
        if not state.get("started") or state.get("ended"):
            return
    if provider == "codex":
        codex(state, row, unique)
    elif provider == "claude":
        claude(state, row, unique, marker)
    elif provider == "agy":
        if row.get("type") == "USER_INPUT":
            turn(state, str(row.get("step_index")))
        if row.get("type") == "PLANNER_RESPONSE" and unique(
            "step", row.get("step_index")
        ):
            model = row.get("model")
            effort = AGY_EFFORT.search(model or "")
            add_request(state, row, provider, model, effort and effort[1])
            for call in row.get("tool_calls") or []:
                if call.get("name") != "finish":
                    add_tool(state, call.get("name"))
    elif (
        provider == "events"
        and row.get("type") == "tool_started"
        and row.get("tool") not in ("StructuredOutput", "finish", "final_answer")
        and unique("tool", row.get("tool_use_id"))
    ):
        add_tool(state, row.get("tool"))


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


class Cache:
    def __init__(self, directory):
        directory = Path(directory)
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.db = sqlite3.connect(directory / "usage-v1.sqlite", timeout=3)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS files (key TEXT PRIMARY KEY, inode INTEGER, pos INTEGER, data TEXT);
            CREATE TABLE IF NOT EXISTS seen (source TEXT, id TEXT, PRIMARY KEY(source,id)) WITHOUT ROWID;
        """)

    def read(self, provider, path, marker=""):
        key = digest("v5|" + provider + "|" + str(path) + "|" + marker)
        with path.open("rb") as stream, self.db:
            stat = os.fstat(stream.fileno())
            self.db.execute("BEGIN IMMEDIATE")
            saved = self.db.execute(
                "SELECT inode,pos,data FROM files WHERE key=?", (key,)
            ).fetchone()

            def fingerprint(pos):
                stream.seek(max(0, pos - 512))
                return hashlib.sha256(stream.read(min(pos, 512))).hexdigest()

            saved_data = None
            if saved and saved[0] == stat.st_ino and saved[1] <= stat.st_size:
                try:
                    parsed = json.loads(saved[2])
                    if parsed.get("tail") == fingerprint(saved[1]):
                        saved_data = parsed
                except ValueError:
                    saved_data = None

            if saved_data is not None:
                stream.seek(saved[1])
                state = saved_data
            else:
                saved = None
                stream.seek(0)
                self.db.execute("DELETE FROM seen WHERE source=?", (key,))
                state = dict(session=counts(), turn=counts(), malformed=0)

            def unique(kind, identity):
                if identity is None:
                    return True
                return (
                    self.db.execute(
                        "INSERT OR IGNORE INTO seen VALUES (?,?)",
                        (key, digest(kind + str(identity))),
                    ).rowcount
                    == 1
                )

            while stream.tell() < stat.st_size:
                pos = stream.tell()
                line = stream.readline()
                if not line.endswith(b"\n"):
                    stream.seek(pos)
                    break
                try:
                    row = json.loads(line)
                    if not marker:
                        environment.ingest(state, provider, row, pos)
                    ingest(provider, state, row, unique, marker)
                except (ValueError, AttributeError, TypeError, KeyError):
                    state["malformed"] += 1
            if not saved or saved[:2] != (stat.st_ino, stream.tell()):
                state["tail"] = fingerprint(stream.tell())
                self.db.execute(
                    "INSERT OR REPLACE INTO files VALUES (?,?,?,?)",
                    (key, stat.st_ino, stream.tell(), json.dumps(state)),
                )
        state.pop("tail", None)
        if state.get("legacy") and not state["session"]["requests"]:
            for field, column in (
                ("input", "input_tokens"),
                ("output", "output_tokens"),
                ("cache", "cached_input_tokens"),
            ):
                state["session"][field] = state["legacy"][column]
            state["partial"] = True
        return state
