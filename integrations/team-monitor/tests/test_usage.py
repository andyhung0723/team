from contextlib import closing
from pathlib import Path
import json
import os
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(BASE), str(BASE / "mods/team-monitor")]
import collector as app
import quota
from install import (
    FILES,
    GENERATED,
    NEW_ACTION,
    OLD_ACTION,
    OLD_PANEL,
    PANEL_BLOCK,
    copy_bindings,
    install,
)

ID = "11111111-2222-4333-8444-555555555555"
OTHER = ID.replace("1", "2")


def write(path, *rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(x) + "\n" for x in rows))
    return path


def codex(n, identity="a"):
    return dict(
        type="token_usage_record",
        payload=dict(
            turn_id=identity,
            response_id=identity,
            model="gpt-6",
            usage=dict(
                input_tokens=n,
                cached_input_tokens=4,
                output_tokens=3,
                reasoning_output_tokens=2,
            ),
        ),
    )


def turn_context(effort, model="gpt-6"):
    return dict(type="turn_context", payload=dict(model=model, effort=effort))


def assistant(identity, model=None, **fields):
    return dict(
        type="assistant",
        **fields,
        message=dict(
            id=identity,
            model=model,
            usage=dict(
                input_tokens=2,
                cache_creation_input_tokens=3,
                cache_read_input_tokens=10,
                output_tokens=4,
            ),
            content=[dict(type="tool_use", name="Bash", id=identity)],
        ),
    )


class Usage(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root = Path(td.name)
        home = patch.object(app, "HOME", self.root)
        home.start()
        self.addCleanup(home.stop)
        # 開額度頁會去問真的 agy。
        agy = patch.object(quota, "agy_executable", return_value=None)
        agy.start()
        self.addCleanup(agy.stop)
        self.cache = app.Cache(self.root / "cache")
        self.addCleanup(self.cache.db.close)
        self.path = (
            self.root / f".codex-work/sessions/2026/01/01/rollout-date-{ID}.jsonl"
        )
        self.transcript = self.root / f".claude/projects/dir/{OTHER}.jsonl"
        self.run = (
            self.root / ".local/share/claude-team/personal/projects/hash/demo/runs"
        )
        self.fg = dict(pid=12, name="codex", argv=[])
        self.codex_terminal = {}
        self.accounts = write(
            self.root / ".config/claude-team/accounts.json",
            dict(
                personal=dict(claude="~/.claude", codex="~/.codex"),
                work=dict(claude="~/.claude-work", codex="~/.codex-work"),
            ),
        )
        self.term = self.root / ".local/state/herdr-core/default/terminals.json"

    def respond(self, **request):
        write(
            self.term,
            dict(
                terminals={
                    "1": dict(
                        address="t1",
                        created_ms=42,
                        state="live",
                        foreground=self.fg,
                        **self.codex_terminal,
                    )
                }
            ),
        )
        return app.respond(self.cache, dict(terminal="t1", **request))

    def test_append_partial_duplicate_rewrite(self):
        write(self.path, codex(5), codex(5))
        with self.path.open("a") as f:
            f.write(json.dumps(codex(6, "b")))
        self.assertEqual(self.cache.read("codex", self.path)["session"]["input"], 5)
        with self.path.open("a") as f:
            f.write("\ninvalid\n")
        state = self.cache.read("codex", self.path)
        self.assertEqual(
            (state["session"]["input"], state["turn"]["input"], state["malformed"]),
            (11, 6, 1),
        )
        write(self.path, codex(7), codex(7), codex(8, "b"), codex(8, "b"))
        self.assertEqual(self.cache.read("codex", self.path)["session"]["input"], 15)

    def test_legacy(self):
        row = dict(
            type="event_msg",
            payload=dict(
                type="token_count",
                info=dict(
                    total_token_usage=dict(
                        total_tokens=11, input_tokens=10, output_tokens=1
                    )
                ),
            ),
        )
        stats = self.cache.read("codex", write(self.path, row, row))
        self.assertEqual(stats["session"]["input"], 10)
        self.assertTrue(stats["partial"])

    def test_binding_pid_profile(self):
        write(self.path, codex(10))
        self.assertEqual(self.respond()["status"], "unbound")
        choice = self.respond(action="list")
        data = dict(action="bind", identity=choice["identity"], key="work/" + ID)
        self.assertEqual(self.respond(**data)["status"], "saved")
        self.assertEqual(self.respond()["session"]["input"], 10)
        self.fg["pid"] = 13
        self.assertEqual(self.respond(**data)["status"], "changed")
        self.assertEqual(self.respond()["status"], "unbound")
        self.fg["name"] = "claude"
        write(self.root / ".claude/sessions/13.json", dict(pid=13, sessionId=OTHER))
        write(self.transcript, assistant("a"), assistant("a"))
        self.assertEqual(self.respond()["key"], "personal/" + OTHER)
        self.assertEqual(self.respond()["session"]["tools"], 1)

    def test_model_and_effort_follow_the_latest_reply(self):
        def latest(*rows):
            state = self.cache.read("claude", write(self.transcript, *rows))
            return state["model"], state.get("effort")

        before = assistant("a", "claude-opus-5-6", effort="xhigh")
        after = assistant("b", "claude-fable-5-2", effort="medium")
        failed = assistant("c", "<synthetic>", isApiErrorMessage=True)
        self.assertEqual(latest(before), ("claude-opus-5-6", "xhigh"))
        self.assertEqual(latest(before, after, failed), ("claude-fable-5-2", "medium"))
        self.assertEqual(
            latest(before, assistant("b", "claude-opus-5-5")), ("claude-opus-5-5", None)
        )

    def test_turn_starts_at_the_last_thing_the_user_said(self):
        def said(identity, content, **fields):
            message = dict(content=content)
            return dict(type="user", promptId=identity, message=message, **fields)

        def turn(*rows):
            state = self.cache.read("claude", write(self.transcript, *rows))
            return state["turn"]["requests"], state["session"]["requests"]

        earlier = (said("1", "第一句"), assistant("a"), said("2", "第二句"))
        worked = (*earlier, assistant("b"))
        summary = said("3", "先前的摘要", isCompactSummary=True)
        self.assertEqual(turn(*worked), (1, 2))
        self.assertEqual(turn(*worked, summary), (1, 2))
        self.assertEqual(turn(*worked, summary, assistant("c")), (2, 3))
        command = said("4", "<command-name>/model</command-name>")
        output = said("4", "<local-command-stdout>ok</local-command-stdout>")
        self.assertEqual(turn(*worked, command, output), (1, 2))
        skill = said("5", "<command-message>team</command-message>")
        self.assertEqual(turn(*worked, skill, assistant("c")), (1, 3))

    def test_worker_usage_continues_after_its_conversation_is_compacted(self):
        begin = dict(type="user", message=dict(content="Team implement marker"))
        summary = dict(
            type="user", isCompactSummary=True, message=dict(content="先前的摘要")
        )
        rows = (begin, assistant("a"), summary, assistant("b"))
        state = self.cache.read("claude", write(self.transcript, *rows), "marker")
        self.assertEqual(state["session"]["requests"], 2)

    def test_codex_effort_comes_from_the_turn(self):
        def effort(*rows):
            return self.cache.read("codex", write(self.path, *rows)).get("effort")

        first = (turn_context("high"), codex(5, "a"))
        self.assertEqual(effort(*first), "high")
        self.assertEqual(effort(*first, turn_context("low")), "high")
        self.assertEqual(effort(*first, turn_context("low"), codex(6, "b")), "low")
        self.assertIsNone(effort(codex(5)))

    def test_agy_effort_is_part_of_the_model_name(self):
        def latest(*models):
            rows = [
                dict(type="PLANNER_RESPONSE", step_index=i, input_tokens=4, model=model)
                for i, model in enumerate(models)
            ]
            state = self.cache.read("agy", write(self.path, *rows))
            return state["model"], state["effort"]

        named = "gemini-4-neon-xhigh"
        self.assertEqual(latest(named), (named, "xhigh"))
        self.assertEqual(latest(named, None), (named, "xhigh"))
        other = "gemini-flash-worker-agy"
        self.assertEqual(latest(named, other), (other, None))

    def named_thread(self, session, name, folder="/work/demo", home=".codex-work"):
        """改名會在最後多一行，前面是舊名稱。"""
        index = self.root / home / "session_index.jsonl"
        rows = index.read_text() if index.exists() else ""
        for thread_name in ("舊名稱", name):
            rows += json.dumps(dict(id=session, thread_name=thread_name)) + "\n"
        write(
            self.root / home / f"sessions/2026/01/01/rollout-date-{session}.jsonl",
            dict(type="session_meta", payload=dict(cwd=folder)),
            codex(5),
        )
        index.write_text(rows)

    def codex_shows(self, title, reported=None, pid=12):
        self.fg["cwd"] = "/work/demo"
        argv = ["/opt/codex", "resume", reported]
        words = {str(pid): dict(record=dict(argv=argv))} if reported else {}
        self.codex_terminal = dict(title=title, resume=dict(words=words))
        found = self.respond()
        return found.get("key", found["status"])

    def test_codex_is_recognised_by_the_name_in_the_title(self):
        self.named_thread(ID, "評估報告")
        self.named_thread(OTHER, "評估", home=".codex")
        for title in ("⠴ 評估報告 | demo", "[ ! ] 評估報告 | demo", "評估報告"):
            self.assertEqual(self.codex_shows(title), "work/" + ID)
        self.assertEqual(self.codex_shows("評估 | demo"), "personal/" + OTHER)
        self.assertEqual(self.codex_shows("舊名稱 | demo"), "unbound")
        self.assertEqual(self.codex_shows("demo"), "unbound")

    def test_codex_long_names_are_cut_in_the_title(self):
        self.named_thread(ID, "長" * 60)
        self.assertEqual(self.codex_shows("長" * 45 + "... | demo"), "work/" + ID)

    def test_codex_with_the_same_name_is_told_apart_by_folder(self):
        self.named_thread(ID, "審查")
        self.named_thread(OTHER, "審查", folder="/work/other")
        self.assertEqual(self.codex_shows("審查 | demo"), "work/" + ID)

    def test_codex_asks_when_name_and_folder_are_both_the_same(self):
        self.named_thread(ID, "審查")
        self.named_thread(OTHER, "審查")
        self.assertEqual(self.codex_shows("審查 | demo"), "unbound")
        self.assertEqual(self.codex_shows("審查 | demo", OTHER), "work/" + OTHER)

    def test_codex_reported_session_must_agree_with_the_title(self):
        self.named_thread(ID, "審查")
        self.named_thread(OTHER, "規劃")
        self.assertEqual(self.codex_shows("demo", ID), "work/" + ID)
        self.assertEqual(self.codex_shows("規劃 | demo", ID), "unbound")
        self.assertEqual(self.codex_shows("demo", ID, pid=99), "unbound")

    def test_codex_title_wins_over_the_command_it_started_with(self):
        self.named_thread(ID, "審查")
        self.named_thread(OTHER, "規劃")
        self.fg["argv"] = ["codex", "resume", ID]
        self.assertEqual(self.codex_shows("審查 | demo"), "work/" + ID)
        self.assertEqual(self.codex_shows("規劃 | demo"), "work/" + OTHER)
        self.assertEqual(self.codex_shows("demo"), "work/" + ID)

    def test_codex_chosen_by_hand_wins(self):
        self.named_thread(ID, "審查")
        self.named_thread(OTHER, "規劃")
        self.assertEqual(self.codex_shows("審查 | demo"), "work/" + ID)
        identity = self.respond(action="list")["identity"]
        self.respond(action="bind", identity=identity, key="work/" + OTHER)
        self.assertEqual(self.codex_shows("審查 | demo"), "work/" + OTHER)

    def test_claude_named_after_its_version(self):
        self.fg.update(name="2.1.354", argv=["/home/me/.local/bin/claude"])
        write(self.root / ".claude/sessions/12.json", dict(pid=12, sessionId=OTHER))
        write(self.transcript, assistant("a"))
        found = self.respond()
        self.assertEqual((found["status"], found["provider"]), ("ready", "claude"))
        self.fg.update(name="zsh", argv=["-zsh"])
        self.assertEqual(self.respond()["status"], "inactive")

    def test_context_window_survives_other_sessions(self):
        self.fg.update(name="claude", argv=["claude", "--resume", OTHER])
        write(self.transcript, assistant("a"))
        statusline = self.root / "statusline.json"
        with patch.object(app, "STATUSLINE", statusline):

            def seen(session, size):
                window = dict(context_window_size=size)
                write(statusline, dict(session_id=session, context_window=window))
                return self.respond().get("window")

            self.assertIsNone(seen(ID, 200000))
            self.assertEqual(seen(OTHER, 1000000), 1000000)
            self.assertEqual(seen(ID, 200000), 1000000)
            self.assertEqual(seen(OTHER, 200000), 200000)

    def test_context_limit_follows_the_percentage_claude_reports(self):
        def limit(tokens, percent, known=None, size=1000000):
            window = dict(
                context_window_size=size,
                total_input_tokens=tokens,
                used_percentage=percent,
            )
            return app.context_limit(window, known)

        for tokens, percent in ((303280, 76), (288033, 72), (326121, 82), (20000, 5)):
            self.assertEqual(limit(tokens, percent), 400000)
        self.assertEqual(limit(20000, 2), 1000000)
        self.assertEqual(limit(150000, 75, size=200000), 200000)
        self.assertEqual(limit(9000, 2, known=400000), 400000)
        self.assertEqual(limit(300000, 30, known=400000), 1000000)
        self.assertEqual(limit(0, 0, known=400000), 400000)
        self.assertIsNone(limit(0, 0))
        self.assertEqual(limit(410000, 100, known=400000), 400000)

    def stalled(self, **tasks):
        projects = self.root / ".local/share/claude-team/personal/projects/hash"
        for age, (task, status) in enumerate(reversed(tasks.items())):
            queue = dict(role="review", phase="review")
            path = projects / task / "state.json"
            write(
                path,
                dict(
                    task=task,
                    workflow=dict(owner=OTHER, status=status, next=queue, history=[]),
                ),
            )
            at = time.time() - age * 60
            os.utime(path, (at, at))
        return self.respond(action="stalled")["flows"]

    def test_stalled_flow_points_to_its_conversation(self):
        self.fg.update(name="claude", argv=["claude", "--resume", OTHER])
        write(self.transcript, assistant("a"))
        (found,) = self.stalled(old="approved", new="paused")
        self.assertEqual(
            (found["task"], found["phase"], found["status"], found["terminal"]),
            ("new", "review", "paused", "t1"),
        )

    def test_newer_flow_replaces_a_stalled_one(self):
        self.fg.update(name="claude", argv=["claude", "--resume", OTHER])
        write(self.transcript, assistant("a"))
        self.assertEqual(self.stalled(old="blocked", new="approved"), [])

    def test_stalled_flow_without_an_open_conversation_is_skipped(self):
        self.assertEqual(self.stalled(new="paused"), [])

    def test_agy(self):
        row = dict(
            type="PLANNER_RESPONSE",
            step_index=2,
            input_tokens=4,
            cache_read_tokens=5,
            output_tokens=3,
            thinking_tokens=2,
            tool_calls=[dict(name="view_file")],
        )
        stats = self.cache.read("agy", write(self.path, row, row))["session"]
        self.assertEqual((stats["input"], stats["output"], stats["tools"]), (9, 5, 1))

    def test_legacy_link_and_completion_events(self):
        run = "run-20261221-091357-d242"
        worker = dict(task="demo", model="fable", role="research", phase="re-review")
        folder = self.run / run
        write(
            folder / "spec.json",
            dict(provider="claude", team=dict(profile="personal", worker=worker)),
        )
        write(
            folder / "result.json",
            dict(
                usage=dict(input_tokens=100, output_tokens=1),
                report=dict(status="done", verdict="request_changes"),
            ),
        )
        write(
            folder / "events.ndjson",
            *[
                dict(type="tool_started", tool_use_id=i, tool=name)
                for i, name in enumerate(
                    ["Read", "StructuredOutput", "final_answer", "finish"]
                )
            ],
        )
        record = dict(
            runId=run,
            task="demo",
            profile="personal",
            role="research",
            provider="claude",
            alias="fable",
            terminalName="demo",
            outcome="done",
        )

        def load(fields):
            output = "1\thc attach demo\n2\t" + json.dumps(fields)
            write(
                self.transcript,
                assistant("a"),
                dict(
                    type="user",
                    message=dict(content=[dict(type="tool_result", content=output)]),
                ),
            )
            return app.collect(
                self.cache, "claude", ("personal", OTHER, self.transcript)
            )["workers"]

        self.assertEqual(load(dict(record, task="other")), [])
        actual = load(record)
        self.assertEqual(len(actual), 1)
        self.assertEqual(actual[0]["stats"]["tools"], 1)
        self.assertEqual(actual[0]["role"], "re-review")
        self.assertEqual(actual[0]["status"], "request_changes")

    def test_native_turns(self):
        marker = "Team test marker\nread brief"
        begin = dict(
            type="response_item", payload=dict(role="user", content=[dict(text=marker)])
        )
        end = dict(type="event_msg", payload=dict(type="task_complete"))
        path = write(
            self.path, codex(5, "old"), begin, codex(10), end, codex(20, "later")
        )
        self.assertEqual(
            self.cache.read("codex", path, "marker")["session"]["input"], 10
        )
        row = dict(
            type="PLANNER_RESPONSE",
            step_index=2,
            input_tokens=4,
            output_tokens=1,
            tool_calls=[dict(name="finish")],
        )
        path = write(
            self.path,
            dict(type="USER_INPUT", content="<USER_REQUEST>\n" + marker),
            row,
            dict(type="USER_INPUT", content="later"),
            dict(row, step_index=4),
        )
        stats = self.cache.read("agy", path, "marker")["session"]
        self.assertEqual((stats["input"], stats["tools"]), (4, 0))
        path = write(
            self.transcript,
            dict(type="user", message=dict(content="Team implement marker")),
            assistant("one"),
        )
        self.assertEqual(
            self.cache.read("claude", path, "marker")["session"]["requests"], 1
        )

    def test_team(self):
        write(self.path, codex(12))
        self.fg["argv"] = ["codex", "resume", ID]
        for name, profile in [
            ("old", None),
            ("other", "personal"),
            ("interactive", "work"),
            ("agy", "work"),
            ("pending", "work"),
        ]:
            commander = (
                dict(profile=profile, sessionId=ID, provider="codex")
                if profile
                else None
            )
            write(
                self.run / name / "spec.json",
                dict(
                    provider="claude" if name == "interactive" else "agy",
                    team=dict(profile="personal", commander=commander),
                ),
            )
        write(
            self.run / "agy/result.json",
            dict(usage=dict(input_tokens=20, output_tokens=1)),
        )
        event = dict(type="tool_started", tool_use_id="a", tool="Read")
        write(self.run / "agy/events.ndjson", event, event)
        write(self.run / "interactive/turn.json", dict(session=OTHER, token="abc"))
        write(self.run / "interactive/result.json", dict(usage=None))
        write(
            self.transcript,
            assistant("old"),
            dict(type="user", message=dict(content="Team discuss abc")),
            assistant("a"),
            assistant("a"),
            dict(type="user", message=dict(content=[dict(type="tool_result")])),
            assistant("b"),
            dict(type="user", message=dict(content="later")),
            assistant("later"),
        )
        for _ in range(2):
            data = self.respond()
            self.assertEqual(len(data["workers"]), 3)
            self.assertTrue(data["teamPartial"])
            stats = data["team"]
            self.assertEqual(
                (stats["input"], stats["output"], stats["tools"]), (62, 12, 3)
            )
            self.assertFalse(stats["cacheKnown"])
            self.assertEqual(data["context"], 12)

    def test_accounts(self):
        self.assertEqual(app.root("claude", "work"), self.root / ".claude-work")
        write(
            self.accounts,
            dict(solo=dict(claude="/opt/claude", codex="~/.codex-work")),
        )
        write(self.path, codex(5))
        self.assertEqual(app.root("claude", "solo"), Path("/opt/claude"))
        self.assertEqual([x[0] for x in app.logs("codex", ID)], ["solo"])
        self.assertEqual(list(app.logs("codex", ID, ("work",))), [])

    def test_without_settings_there_is_one_unnamed_account(self):
        self.accounts.unlink()
        write(self.root / f".codex/sessions/2026/01/01/rollout-date-{ID}.jsonl", codex(5))
        self.assertEqual(list(app.accounts()), ["default"])
        self.assertEqual(app.root("claude", "default"), self.root / ".claude")
        self.fg["argv"] = ["codex", "resume", ID]
        data = self.respond(quotas=True)
        self.assertEqual(data["key"], "default/" + ID)
        self.assertIsNone(data["accountLabel"])
        self.assertEqual([x["label"] for x in data["quotas"]], [None, None])

    def test_account_names_come_from_the_settings(self):
        both = json.loads(self.accounts.read_text())
        both["work"]["label"] = "客戶 A"
        write(self.accounts, both)
        write(self.path, codex(5))
        self.fg["argv"] = ["codex", "resume", ID]
        data = self.respond(quotas=True)
        self.assertEqual(data["accountLabel"], "客戶 A")
        self.assertEqual(
            [(x["provider"], x["account"], x["label"]) for x in data["quotas"]],
            [
                ("claude", "personal", "personal"),
                ("claude", "work", "客戶 A"),
                ("codex", "personal", "personal"),
                ("codex", "work", "客戶 A"),
            ],
        )
        self.fg["argv"] = ["codex"]
        labels = {c["accountLabel"] for c in app.candidates("codex", None)}
        self.assertEqual(labels, {"客戶 A"})

    def test_flows_belong_to_the_commander(self):
        write(self.path, codex(12))
        self.fg["argv"] = ["codex", "resume", ID]
        tasks = self.run.parents[1]

        def begin(task, owner, status="ready"):
            stage = dict(role="implement", phase="implement")
            write(
                tasks / task / "state.json",
                dict(
                    task=task,
                    alias="opus",
                    runId="run-1",
                    workflow=dict(
                        owner=owner,
                        tier="light",
                        status=status,
                        history=[],
                        queue=[stage],
                        next=stage,
                    ),
                ),
            )

        begin("planned", ID)
        begin("foreign", OTHER)
        begin("started", ID, "running")
        write(
            tasks / "started/runs/run-1/spec.json",
            dict(
                provider="claude",
                effort="high",
                team=dict(
                    profile="personal",
                    commander=dict(profile="work", sessionId=ID, provider="codex"),
                    worker=dict(task="started", model="opus", role="implement"),
                ),
            ),
        )
        flows = self.respond()["flows"]
        self.assertEqual([f["task"] for f in flows], ["started", "planned"])
        node = flows[0]["nodes"][0]
        self.assertEqual((node["state"], node["effort"]), ("running", "high"))

    def layout(self, *blocks):
        path = self.root / "layouts/main-popup.json"
        write(
            path,
            dict(
                children=[
                    dict(id="sidebar", children=[dict(id="sidebar-lists"), *blocks])
                ]
            ),
        )
        return path

    def blocks(self, path):
        return [x["id"] for x in app.read(path)["children"][0]["children"]]

    def test_every_module_is_installed(self):
        source = BASE / "mods/team-monitor"
        files = {p.name for p in source.glob("[!.]*.*") if p.is_file()}
        self.assertEqual(set(FILES), files - set(GENERATED))

    def test_install(self):
        layout = self.layout()
        original = app.read(layout)
        self.assertEqual(len(install(self.root, dry_run=True)), len(FILES) + 1)
        self.assertFalse((self.root / "mods").exists())
        install(self.root)
        self.assertEqual(install(self.root), [])
        self.assertEqual(
            len(list(self.root.glob("backups/*/layouts/main-popup.json"))), 1
        )
        install(self.root, remove=True)
        self.assertEqual(app.read(layout), original)
        self.assertFalse((self.root / "mods/team-monitor").exists())

    def test_install_replaces_the_old_panel(self):
        layout = self.layout(dict(id="session-usage"), dict(id="footer"))
        old = self.root / "mods/session-usage"
        for name in ("main.js", "jsconfig.json"):
            write(old / name, dict(old=True))
        install(self.root)
        self.assertEqual(
            self.blocks(layout), ["sidebar-lists", "team-monitor", "footer"]
        )
        self.assertFalse(old.exists())
        self.assertEqual(len(list(self.root.glob("backups/*/mods/session-usage/*"))), 2)
        self.assertEqual(install(self.root), [])

    def right_panel(self, *children, active="todo"):
        path = self.layout()
        layout = app.read(path)
        stack = dict(id="panel-body", type="stack", active=active)
        stack["children"] = [dict(id="files"), *children, dict(id="todo")]
        panel = dict(id="panel", size=dict(px=440), children=[stack])
        layout["children"].append(panel)
        write(path, layout)
        return path

    def stack(self, path):
        return app.read(path)["children"][1]["children"][0]

    def test_agent_panel_takes_the_place_of_the_old_one(self):
        old = dict(id="context", type="block", content=dict(mod=OLD_PANEL))
        layout = self.right_panel(old, active="context")
        folder = self.root / "mods" / OLD_PANEL
        for name in ("main.js", "collector.js", "target.svg"):
            write(folder / name, dict(old=True))
        keys = {"global": {"ctrl-b a": OLD_ACTION, "cmd-t": "tab.new"}}
        write(self.root / "keys.json", keys)
        install(self.root)
        self.assertEqual(
            [x["id"] for x in self.stack(layout)["children"]],
            ["files", "context", "todo"],
        )
        self.assertEqual(self.stack(layout)["children"][1], PANEL_BLOCK)
        self.assertEqual(self.stack(layout)["active"], "context")
        self.assertFalse(folder.exists())
        self.assertEqual(
            app.read(self.root / "keys.json")["global"],
            {"ctrl-b a": NEW_ACTION, "cmd-t": "tab.new"},
        )
        backups = {p.name for p in self.root.glob("backups/**/*") if p.is_file()}
        self.assertLessEqual(
            {"main.js", "collector.js", "target.svg", "keys.json"}, backups
        )
        self.assertEqual(install(self.root), [])
        install(self.root, remove=True)
        self.assertEqual(
            [x["id"] for x in self.stack(layout)["children"]], ["files", "todo"]
        )
        self.assertEqual(self.stack(layout)["active"], "files")
        self.assertEqual(
            app.read(self.root / "keys.json")["global"], {"cmd-t": "tab.new"}
        )

    def test_agent_panel_is_added_when_there_was_none(self):
        layout = self.right_panel()
        install(self.root)
        self.assertEqual(self.stack(layout)["children"][-1], PANEL_BLOCK)
        self.assertEqual(self.stack(layout)["active"], "todo")

    def test_someone_elses_context_panel_is_left_alone(self):
        mine = dict(id="context", type="block", content=dict(mod="mine"))
        layout = self.right_panel(mine)
        install(self.root)
        self.assertIn(mine, self.stack(layout)["children"])
        self.assertNotIn(PANEL_BLOCK, self.stack(layout)["children"])
        install(self.root, remove=True)
        self.assertIn(mine, self.stack(layout)["children"])

    def test_remove_does_not_touch_an_old_panel_still_in_use(self):
        old = dict(id="context", type="block", content=dict(mod=OLD_PANEL))
        layout = self.right_panel(old)
        script = write(self.root / "mods" / OLD_PANEL / "main.js", dict(old=True))
        self.assertEqual(install(self.root, remove=True), [])
        self.assertIn(old, self.stack(layout)["children"])
        self.assertTrue(script.exists())

    def test_failed_install_puts_everything_back(self):
        old = dict(id="context", type="block", content=dict(mod=OLD_PANEL))
        layout = self.right_panel(old)
        script = write(self.root / "mods" / OLD_PANEL / "main.js", dict(old=True))
        keys = write(self.root / "keys.json", {"global": {"ctrl-b a": OLD_ACTION}})
        before = {p: p.read_bytes() for p in (layout, script, keys)}
        real = Path.unlink

        def fail(path, *args, **kwargs):
            if path == script:
                raise OSError("busy")
            real(path, *args, **kwargs)

        with patch.object(Path, "unlink", fail), self.assertRaises(OSError):
            install(self.root)
        self.assertEqual({p: p.read_bytes() for p in before}, before)
        self.assertFalse((self.root / "mods/team-monitor/main.js").exists())

    def test_install_keeps_files_it_does_not_own(self):
        self.layout(dict(id="session-usage"))
        note = write(self.root / "mods/session-usage/notes.txt", dict(mine=True))
        install(self.root)
        self.assertTrue(note.exists())

    def test_bindings_move_once(self):
        cache = self.root / ".cache"
        with closing(app.Cache(cache / "herdr-usage").db) as db, db:
            db.execute("CREATE TABLE bindings(id TEXT, selection TEXT)")
            db.execute("INSERT INTO bindings VALUES ('a', 'work/x')")
        copy_bindings(cache)
        with closing(app.Cache(cache / "team-monitor").db) as db, db:
            self.assertEqual(
                db.execute("SELECT * FROM bindings").fetchall(), [("a", "work/x")]
            )
            db.execute("DELETE FROM bindings")
        copy_bindings(cache)
        with closing(app.Cache(cache / "team-monitor").db) as db:
            self.assertEqual(db.execute("SELECT * FROM bindings").fetchall(), [])
