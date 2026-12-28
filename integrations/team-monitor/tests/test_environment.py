"""環境頁只相信對話自己的載入紀錄，設定檔只用來比對。"""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(BASE / "mods/team-monitor")]
import collector as app

SESSION = "11111111-2222-4333-8444-555555555555"
PID = 12
AT = "2026-01-01T00:00:00.000Z"
AT_MS = 1_767_225_600_000
CONTEXT7 = "context7@official"


def attachment(kind, **fields):
    return dict(type="attachment", timestamp=AT, attachment=dict(type=kind, **fields))


def instructions(*files, **fields):
    return attachment(
        "instructions",
        files=[dict(path=str(p), type=kind, content=text) for p, kind, text in files],
        **fields,
    )


def listing(*names, initial=True):
    return attachment(
        "skill_listing",
        names=list(names),
        isInitial=initial,
        content="\n".join(f"- {name}: 說明 {name}\n  第二行" for name in names),
    )


def tools(*added, removed=(), **fields):
    return attachment(
        "deferred_tools_delta",
        addedNames=list(added),
        removedNames=list(removed),
        **fields,
    )


def connected(*names):
    return attachment("mcp_instructions_delta", addedNames=list(names), removedNames=[])


COMPACTED = dict(type="system", subtype="compact_boundary")


def world(full=True, **state):
    return dict(type="world_state", payload=dict(full=full, state=state))


class Environment(unittest.TestCase):
    provider = "claude"
    account = "personal"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        home = patch.object(app, "HOME", self.home)
        home.start()
        self.addCleanup(home.stop)
        self.cache = app.Cache(self.home / "cache")
        self.addCleanup(self.cache.db.close)
        self.project = self.home / "work/project"
        self.project.mkdir(parents=True)
        self.argv = [self.provider]
        self.started = AT_MS - 1000
        self.root = self.home / ".claude"
        self.write(
            ".config/claude-team/accounts.json",
            dict(
                personal=dict(claude="~/.claude", codex="~/.codex"),
                work=dict(claude="~/.claude-work", codex="~/.codex-work"),
            ),
        )

    def write(self, path, value=""):
        path = self.home / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value if isinstance(value, str) else json.dumps(value))
        return path

    def settings(self, root=".claude", plugins=None, servers=()):
        self.write(f"{root}/settings.json", dict(enabledPlugins=plugins or {}))
        self.write(
            f"{root}/.claude.json",
            dict(mcpServers={name: dict(env=dict(KEY="secret")) for name in servers}),
        )

    def plugin(self, name, *files, root=".claude"):
        folder = self.home / root / "plugins/cache/official" / name / "1.0"
        for file in files:
            self.write(folder / file, "{}")
        listed = self.home / root / "plugins/installed_plugins.json"
        known = app.read(listed).get("plugins", {})
        known[name + "@official"] = [dict(scope="user", installPath=str(folder))]
        self.write(listed, dict(plugins=known))
        return folder

    def log(self, *rows):
        path = self.root / f"projects/dir/{SESSION}.jsonl"
        self.write(path, "".join(json.dumps(row) + "\n" for row in rows))
        self.write(
            self.root / f"sessions/{PID}.json",
            dict(pid=PID, sessionId=SESSION, startedAt=self.started),
        )

    def respond(self, **request):
        foreground = dict(
            pid=PID, name=self.provider, argv=self.argv, cwd=str(self.project)
        )
        terminal = dict(address="t1", created_ms=1, state="live", foreground=foreground)
        self.write(
            ".local/state/herdr-core/default/terminals.json",
            dict(terminals={"1": terminal}),
        )
        return app.respond(self.cache, dict(terminal="t1", **request))

    def page(self):
        return self.respond(environment=True)["environment"]

    def read_rule(self, index):
        rule = self.page()["rules"][index]
        return self.respond(action="rule", path=rule["path"], scope=rule["scope"])

    def servers(self):
        return {
            s["name"]: (s["source"], s["status"], s["tools"])
            for s in self.page()["servers"]
        }

    def changes(self):
        return [(c["name"], c["kind"], c["state"]) for c in self.page()["changes"]]


class ClaudeRules(Environment):
    def test_rules_come_from_the_record_not_the_disk(self):
        self.settings()
        loaded = self.write(".claude/CLAUDE.md", "全域\n第二行\n")
        self.write("work/project/CLAUDE.md", "這份沒有載入")
        self.log(instructions((loaded, "User", "全域\n第二行")))
        rules = self.page()["rules"]
        self.assertEqual(
            [(r["name"], r["scope"], r["lines"], r["state"]) for r in rules],
            [("CLAUDE.md", "user", 2, "same")],
        )
        self.assertFalse(self.respond()["drift"])

    def test_edited_rule_is_outdated_until_loaded_again(self):
        self.settings()
        rule = self.write("work/project/CLAUDE.md", "舊版")
        memory = self.write(".claude/projects/dir/memory/MEMORY.md", "舊記憶")
        rows = [instructions((rule, "Project", "舊版"), (memory, "AutoMem", "舊記憶"))]
        self.log(*rows)
        self.assertFalse(self.respond()["drift"])
        memory.write_text("Claude 自己改的")
        self.assertFalse(self.respond()["drift"])
        rule.write_text("新版")
        self.assertTrue(self.respond()["drift"])
        self.assertEqual(
            [r["state"] for r in self.page()["rules"]], ["changed", "same"]
        )
        rule.unlink()
        self.assertEqual(self.page()["rules"][0]["state"], "missing")
        rule.write_text("新版")
        self.log(*rows, instructions((rule, "Project", "新版"), changed=True))
        self.assertFalse(self.respond()["drift"])
        self.assertEqual(len(self.page()["rules"]), 2)

    def test_compaction_replaces_rules_and_forgets_folder_rules(self):
        self.settings()
        old, new = self.write("old/CLAUDE.md", "舊"), self.write("new/CLAUDE.md", "新")
        folder = self.write("work/project/web/CLAUDE.md", "---\na: 1\n---\n網頁")
        nested = attachment(
            "nested_memory",
            path=str(folder),
            content=dict(
                path=str(folder),
                type="Project",
                content="網頁",
                rawContent=folder.read_text(),
                contentDiffersFromDisk=True,
            ),
        )
        self.log(instructions((old, "User", "舊")), nested, nested)
        rules = self.page()["rules"]
        self.assertEqual([r["scope"] for r in rules], ["user", "folder"])
        self.assertEqual((rules[1]["lines"], self.read_rule(1)["text"]), (1, "網頁"))
        self.assertFalse(self.respond()["drift"])
        self.log(
            instructions((old, "User", "舊")),
            nested,
            COMPACTED,
            instructions((new, "User", "新")),
        )
        self.assertEqual([r["path"] for r in self.page()["rules"]], [str(new)])
        self.log(nested, instructions((old, "User", "舊")))
        self.assertEqual([r["scope"] for r in self.page()["rules"]], ["user", "folder"])

    def test_what_subagents_load_does_not_count(self):
        self.settings()
        mine, other = self.write("a/CLAUDE.md", "我"), self.write("b/CLAUDE.md", "它")
        self.log(
            instructions((mine, "User", "我")),
            dict(instructions((other, "User", "它")), isSidechain=True),
        )
        self.assertEqual([r["path"] for r in self.page()["rules"]], [str(mine)])

    def test_rule_text_is_the_loaded_version(self):
        self.settings()
        overall = self.write(".claude/CLAUDE.md", "全域")
        rule = self.write("work/project/CLAUDE.md", "第一版")
        self.log(
            instructions((overall, "User", "全域")),
            instructions((rule, "Project", "第一版"), changed=True),
        )
        rule.write_text("第二版")
        self.assertEqual(self.read_rule(0)["text"], "全域")
        self.assertEqual(self.read_rule(1)["text"], "第一版")
        self.assertEqual(
            self.respond(action="rule", path="/etc/passwd")["status"], "changed"
        )
        stored = self.cache.db.execute("SELECT data FROM files").fetchall()
        self.assertNotIn("第一版", str(stored))


class ClaudeSkills(Environment):
    def test_skills_are_grouped_by_origin(self):
        self.settings(plugins={"tools@official": True})
        self.plugin("tools", "skills/lint/SKILL.md")
        self.write(".claude/skills/mine/SKILL.md")
        self.write(".claude/commands/daily.md")
        self.write("work/project/.claude/skills/local/SKILL.md")
        self.log(
            listing("mine", "daily", "local", "tools:lint", "init"),
            listing("anthropic-skills:docs", "claude_ai_Jira:plan", initial=False),
            listing("plugin_tools_hub:guide", initial=False),
        )
        self.assertEqual(
            self.page()["skills"],
            dict(
                own=["daily", "local", "mine"],
                plugin=["plugin_tools_hub:guide", "tools:lint"],
                claudeai=["anthropic-skills:docs", "claude_ai_Jira:plan"],
                builtin=["init"],
            ),
        )

    def test_descriptions_are_read_on_demand(self):
        self.settings()
        self.log(
            listing("old"), COMPACTED, listing("a", "a-b"), listing("c", initial=False)
        )
        notes = self.respond(action="skills")["notes"]
        self.assertEqual(
            notes, {name: f"說明 {name}\n第二行" for name in ("a", "a-b", "c")}
        )
        stored = self.cache.db.execute("SELECT data FROM files").fetchall()
        self.assertNotIn("說明", str(stored))

    def test_other_account_is_never_read(self):
        self.settings(plugins={"mine@official": True}, servers=["personal-only"])
        self.write(".claude/skills/personal/SKILL.md")
        self.root = self.home / ".claude-work"
        self.settings(".claude-work", servers=["office"])
        self.write(".claude.json", dict(mcpServers=dict(personal={})))
        self.log(listing("init"), tools("mcp__office__a", failedMcpServers=[]))
        page = self.page()
        self.assertEqual([s["name"] for s in page["servers"]], ["office"])
        self.assertEqual(page["skills"]["builtin"], ["init"])
        self.assertEqual(page["changes"], [])


class ClaudeServers(Environment):
    def test_each_server_has_a_status(self):
        self.settings(servers=["browser", "broken", "idle", "slow"])
        self.plugin("docs", ".mcp.json")
        self.log(
            tools(
                "Read",
                "mcp__browser__click",
                "mcp__browser__open",
                "mcp__plugin_docs_hub__search",
                "mcp__claude_ai_Google_Drive__authenticate",
                "mcp__claude_ai_Google_Drive__complete_authentication",
                "mcp__artifacts__get",
                failedMcpServers=[dict(name="broken", errorCode="404", willRetry="no")],
                pendingMcpServers=["slow"],
            ),
            attachment(
                "prompt_snapshot", leadingTools=["Bash", "mcp__artifacts__publish"]
            ),
            connected("claude.ai Notes"),
        )
        self.assertEqual(
            self.servers(),
            {
                "broken": ("settings", "failed", None),
                "browser": ("settings", "ready", 2),
                "slow": ("settings", "pending", None),
                "idle": ("settings", "unloaded", None),
                "hub": ("plugin", "ready", 1),
                "Google Drive": ("claudeai", "signin", None),
                "Notes": ("claudeai", "ready", None),
                "artifacts": ("builtin", "ready", 2),
            },
        )
        self.assertNotIn("secret", json.dumps(self.page()))

    def test_tools_follow_removal_and_compaction(self):
        self.settings(servers=["a", "b"])
        first = tools("mcp__a__x", "mcp__a__y", "mcp__b__x", failedMcpServers=[])
        self.log(first, tools(removed=["mcp__a__y"]))
        self.assertEqual(self.servers()["a"], ("settings", "ready", 1))
        self.log(first, connected("b"), COMPACTED, tools("mcp__a__x"), connected("a"))
        self.assertEqual(
            self.servers(),
            {"a": ("settings", "ready", 1), "b": ("settings", "unloaded", None)},
        )

    def test_failure_survives_compaction_until_it_connects(self):
        self.settings(servers=["a"])
        broken = tools(failedMcpServers=[dict(name="a")])
        self.log(broken, COMPACTED, tools("Read"))
        self.assertEqual(self.servers()["a"][1], "failed")
        self.log(broken, COMPACTED, tools("Read"), tools("mcp__a__x"))
        self.assertEqual(self.servers()["a"][1], "ready")

    def test_disabled_and_unapproved_project_servers_are_not_expected(self):
        self.settings()
        self.write(
            ".claude/.claude.json",
            dict(
                mcpServers=dict(off={}, on={}),
                projects={
                    str(self.project): dict(
                        mcpServers=dict(local={}),
                        disabledMcpServers=["off"],
                        enabledMcpjsonServers=["shared"],
                    )
                },
            ),
        )
        self.write("work/project/.mcp.json", dict(mcpServers=dict(shared={}, new={})))
        self.log(tools("Read", failedMcpServers=[]))
        self.assertEqual(sorted(self.servers()), ["local", "on", "shared"])


class ClaudeChanges(Environment):
    def test_plugins_changed_after_the_conversation_started(self):
        self.settings(plugins={"new@official": True, "kept@official": True})
        for name in ("new", "kept", "gone"):
            self.plugin(name, "skills/x/SKILL.md")
        self.log(listing("gone:x", "kept:x"), tools("Read", failedMcpServers=[]))
        self.assertEqual(
            self.changes(), [("gone", "plugin", "removed"), ("new", "plugin", "added")]
        )
        self.assertTrue(self.respond()["drift"])

    def test_plugins_without_skills_or_servers_are_only_named(self):
        self.settings(plugins={"theme@official": True, CONTEXT7: True})
        self.plugin("theme", "hooks/hooks.json")
        self.plugin("context7", ".mcp.json")
        self.log(
            listing("init"),
            tools("Read", failedMcpServers=[dict(name="plugin:context7:context7")]),
        )
        page = self.page()
        self.assertEqual(page["changes"], [])
        self.assertEqual(
            page["plugins"],
            [
                dict(name="context7", skills=0, servers=1, silent=False),
                dict(name="theme", skills=0, servers=0, silent=True),
            ],
        )

    def test_skills_only_people_can_run_are_not_expected(self):
        self.settings(plugins={"manual@official": True})
        folder = self.plugin("manual", "hooks/hooks.json")
        only_me = "---\nname: x\ndisable-model-invocation: true\n---\n"
        self.write(folder / "skills/x/SKILL.md", only_me)
        self.log(listing("init"), tools("Read"))
        self.assertEqual(self.changes(), [])
        self.write(folder / "commands/y.md", "內容")
        self.assertEqual(self.changes(), [("manual", "plugin", "added")])

    def test_project_settings_override_the_account(self):
        self.settings(plugins={"a@official": True})
        self.plugin("a", "skills/x/SKILL.md")
        self.log(listing("init"), tools("Read"))
        self.assertEqual(self.changes(), [("a", "plugin", "added")])
        self.write(
            "work/project/.claude/settings.local.json",
            dict(enabledPlugins={"a@official": False}),
        )
        self.assertEqual(self.changes(), [])

    def test_removed_server_is_noticed_once_seen_in_the_settings(self):
        self.settings(servers=["a"])
        self.log(tools("mcp__a__x", "mcp__new_builtin__x", failedMcpServers=[]))
        self.assertEqual(self.changes(), [])
        self.settings()
        self.assertEqual(self.changes(), [("a", "mcp", "removed")])
        self.settings(servers=["a", "b"])
        self.assertEqual(self.changes(), [("b", "mcp", "added")])

    def test_servers_seen_in_another_account_do_not_count(self):
        self.settings(servers=["a"])
        self.log(tools("mcp__a__x", failedMcpServers=[]))
        self.assertEqual(self.changes(), [])
        (self.root / f"sessions/{PID}.json").unlink()
        self.root = self.home / ".claude-work"
        self.settings(".claude-work")
        self.log(tools("mcp__a__x", failedMcpServers=[]))
        self.assertEqual(self.changes(), [])

    def test_restart_clears_a_removed_plugin_before_the_next_listing(self):
        """接回對話時只補新的 skill，不會說少了哪些。"""
        self.settings()
        self.plugin("gone", "skills/x/SKILL.md")
        self.log(listing("gone:x", "init"), tools("Read"))
        self.assertEqual(self.changes(), [("gone", "plugin", "removed")])
        self.started = AT_MS + 1000
        self.log(listing("gone:x", "init"), tools("Read"))
        self.assertEqual(self.changes(), [])
        self.assertEqual(self.page()["skills"]["plugin"], [])

    def test_conversation_with_its_own_settings_is_not_compared(self):
        self.settings(plugins={"a@official": True}, servers=["b"])
        self.plugin("a", "skills/x/SKILL.md")
        self.argv = ["claude", "--strict-mcp-config", "--mcp-config", "x.json"]
        self.log(listing("init"), tools("mcp__c__x", failedMcpServers=[]))
        page = self.page()
        self.assertTrue(page["isolated"])
        self.assertEqual(page["changes"], [])
        self.assertEqual([s["name"] for s in page["servers"]], ["c"])


class MissingRecords(Environment):
    def test_old_conversation_without_records(self):
        self.settings(plugins={"a@official": True}, servers=["b"])
        self.plugin("a", "skills/x/SKILL.md")
        self.log(dict(type="user", message=dict(content="hi")))
        self.assertEqual(self.page()["status"], "missing")
        self.assertFalse(self.respond()["drift"])

    def test_partly_recorded_sections_are_unknown_not_empty(self):
        self.settings(servers=["b"])
        self.log(listing("init"))
        page = self.page()
        self.assertEqual((page["rules"], page["servers"]), (None, None))
        self.assertEqual(page["changes"], [])

    def test_unreadable_record_is_reported_without_touching_usage(self):
        self.settings()
        self.log(listing("init"), attachment("instructions", files="改版了"))
        self.assertTrue(self.page()["unreadable"])
        self.assertFalse(self.respond()["partial"])


class Codex(Environment):
    provider = "codex"

    def setUp(self):
        super().setUp()
        self.root = self.home / ".codex"
        self.argv = ["codex", "resume", SESSION]

    def log(self, *rows):
        self.write(
            self.root / f"sessions/2026/01/01/rollout-x-{SESSION}.jsonl",
            "".join(json.dumps(row) + "\n" for row in rows),
        )

    def config(self, text):
        self.write(self.root / "config.toml", text)

    def skills(self, *entries):
        roots = {
            "r0": self.root / "skills",
            "r1": self.root / "skills/.system",
            "r2": self.root / "plugins/cache/market",
        }
        lines = [f"- `{key}` = `{path}`" for key, path in roots.items()]
        lines += [f"- {name}: 說明 (file: {file})" for name, file in entries]
        return dict(body="## Skills\n" + "\n".join(lines))

    def test_loaded_rules_skills_and_servers(self):
        self.config(
            '[mcp_servers.dev-tools]\ncommand = "x"\n[mcp_servers.dev-tools.env]\n'
            'KEY = "secret"\n[mcp_servers.off]\nenabled = false # 關掉\n'
            '[mcp_servers.idle]\n[plugins."figma@market"]\nenabled = true\n'
        )
        self.write(self.root / "AGENTS.md", "全域")
        self.write("work/project/AGENTS.md", "專案\n規則")
        text = "全域\n\n--- project-doc ---\n\n專案\n規則"
        self.log(
            world(
                host_skills=self.skills(
                    ("mine", "r0/mine/SKILL.md"),
                    ("imagegen", "r1/imagegen/SKILL.md"),
                    ("figma:use", "r2/figma/1.0/skills/use/SKILL.md"),
                ),
                tools=dict(mcp__dev_tools="", message_user="x"),
            ),
            world(False, agents_md=dict(directory=str(self.project), text=text)),
            world(False, tools=dict(mcp__codex_apps__drive="雲端")),
        )
        page = self.page()
        self.assertEqual(
            [(r["scope"], r["path"], r["lines"], r["state"]) for r in page["rules"]],
            [
                ("user", str(self.root / "AGENTS.md"), 1, "same"),
                ("project", str(self.project / "AGENTS.md"), 2, "same"),
            ],
        )
        self.assertEqual(
            page["skills"],
            dict(own=["mine"], plugin=["figma:use"], claudeai=[], builtin=["imagegen"]),
        )
        self.assertEqual(
            self.servers(),
            {
                "dev-tools": ("settings", "ready", None),
                "idle": ("settings", "unloaded", None),
                "drive": ("chatgpt", "ready", None),
            },
        )
        self.assertEqual(
            page["changes"], [dict(name="idle", kind="mcp", state="added")]
        )
        self.assertEqual(self.read_rule(1)["text"], "專案\n規則")
        self.assertEqual(self.respond(action="skills")["notes"]["mine"], "說明")
        self.assertNotIn("secret", json.dumps(page))

    def test_descriptions_codex_left_out_come_from_the_file(self):
        """skill 很多時 Codex 只載入名稱。"""
        self.write(
            self.root / "skills/mine/SKILL.md", "---\ndescription: 檔案裡的說明\n---\n"
        )
        self.log(
            world(
                host_skills=dict(
                    body=f"- `r0` = `{self.root}/skills`\n"
                    "- mine: (file: r0/mine/SKILL.md)\n- lost: (file: r0/lost/SKILL.md)"
                )
            )
        )
        self.assertEqual(
            self.respond(action="skills")["notes"], dict(mine="檔案裡的說明", lost="")
        )

    def test_compaction_replaces_everything(self):
        self.log(
            world(tools=dict(mcp__old="")),
            world(False, tools=dict(mcp__more="")),
            world(tools=dict(mcp__new="")),
        )
        self.assertEqual(list(self.servers()), ["new"])

    def test_plugins_the_record_cannot_show_are_not_reported(self):
        """雲端外掛不在設定檔，只給人手動叫用的 skill 不進清單，外掛的 MCP 也看不出來源。"""
        self.config(
            '[plugins."manual@market"]\n[plugins."hub@market"]\n[plugins."new@market"]\n'
        )
        cache = self.root / "plugins/cache/market"
        self.write(cache / "remote/1.0/skills/use/SKILL.md")
        self.write(cache / "manual/1.0/skills/plan/SKILL.md")
        self.write(
            cache / "manual/1.0/skills/plan/agents/openai.yaml",
            "policy:\n  allow_implicit_invocation: false\n",
        )
        self.write(cache / "hub/1.0/.mcp.json", "{}")
        self.write(cache / "new/1.0/skills/a/SKILL.md")
        listed = self.skills(("remote:use", "r2/remote/1.0/skills/use/SKILL.md"))
        self.log(world(host_skills=listed, tools=dict(mcp__hub="")))
        self.assertEqual(self.changes(), [("new", "plugin", "added")])
        plugins = {p["name"]: p["silent"] for p in self.page()["plugins"]}
        self.assertEqual(plugins, dict(remote=False, manual=True, hub=True))
        self.config("")
        self.assertEqual(self.changes(), [])
        self.config('[plugins."remote@market"]\n')
        self.assertEqual(self.changes(), [])
        self.config("")
        self.assertEqual(self.changes(), [("remote", "plugin", "removed")])

    def test_edited_rules(self):
        self.config("")
        self.write(self.root / "AGENTS.md", "新")
        self.log(world(agents_md=dict(text="舊"), host_skills=self.skills()))
        self.assertEqual([r["state"] for r in self.page()["rules"]], ["changed"])
        self.assertTrue(self.respond()["drift"])

    def test_project_rules_from_several_folders(self):
        self.config("")
        (self.home / "work/.git").mkdir()
        self.write("work/AGENTS.md", "上層")
        self.write("work/project/AGENTS.md", "下層")
        joined = "--- project-doc ---\n\n上層\n\n下層"
        self.log(world(agents_md=dict(directory=str(self.project), text=joined)))
        self.assertEqual(
            [(r["scope"], r["state"]) for r in self.page()["rules"]],
            [("project", "same")],
        )

    def test_conversation_can_be_resumed(self):
        self.log(world())
        self.assertEqual(
            self.page()["conversation"]["resume"],
            f"cd {self.project} && codex resume {SESSION}",
        )
        (self.home / ".codex").rename(self.home / ".codex-work")
        self.assertEqual(
            self.page()["conversation"]["resume"],
            f"cd {self.project} && "
            f"CODEX_HOME={self.home}/.codex-work codex resume {SESSION}",
        )

    def test_older_rollout_without_records(self):
        self.config("[mcp_servers.a]\n")
        self.log(dict(type="session_meta", payload=dict(cwd=str(self.project))))
        self.assertEqual(self.page()["status"], "missing")


class Agy(Environment):
    provider = "agy"

    def setUp(self):
        super().setUp()
        log = f".gemini/antigravity-cli/brain/{SESSION}/.system_generated/logs"
        self.transcript = self.write(
            log + "/transcript.jsonl", '{"type":"USER_INPUT"}\n'
        )
        self.argv = ["agy", "--resume", SESSION]

    def test_conversation_can_be_resumed(self):
        self.assertEqual(
            self.page()["conversation"],
            dict(
                id=SESSION,
                folder=str(self.project),
                file=str(self.transcript),
                resume=f"cd {self.project} && agy --conversation {SESSION}",
            ),
        )

    def test_settings_are_not_reported_as_loaded(self):
        self.write(".gemini/GEMINI.md", "全域")
        self.write("work/project/AGENTS.md", "專案")
        self.write(".gemini/config/mcp_config.json", dict(mcpServers=dict(docs={})))
        self.write(
            "work/project/.agents/skills/mine/SKILL.md",
            "---\nname: mine\ndescription: 我的說明\n---\n內容",
        )
        page = self.page()
        self.assertEqual(page["status"], "settings")
        self.assertEqual([r["scope"] for r in page["rules"]], ["user", "project"])
        self.assertEqual(page["skills"]["own"], ["mine"])
        self.assertEqual(self.servers(), {"docs": ("settings", None, None)})
        self.assertFalse(self.respond()["drift"])
        self.assertEqual(self.read_rule(1)["text"], "專案")
        self.assertEqual(self.respond(action="skills")["notes"], dict(mine="我的說明"))
        other = self.write("secret.txt", "別的檔案")
        reply = self.respond(action="rule", path=str(other), scope="user")
        self.assertEqual(reply, dict(status="changed"))

    def test_empty_config_file(self):
        log = f".gemini/antigravity-cli/brain/{SESSION}/.system_generated/logs"
        self.write(log + "/transcript.jsonl", '{"type":"USER_INPUT"}\n')
        self.argv = ["agy", "--resume", SESSION]
        self.write(".gemini/config/mcp_config.json", "")
        self.assertEqual(self.page()["servers"], [])


class Conversation(Environment):
    def test_resume_starts_where_the_conversation_did(self):
        """手動選的對話可能來自別的資料夾，路徑也可能有空白。"""
        self.settings()
        folder = self.home / "work/my project"
        self.log(dict(type="user", cwd=str(folder)), listing("init"))
        self.assertEqual(
            self.page()["conversation"],
            dict(
                id=SESSION,
                folder=str(folder),
                file=str(self.root / f"projects/dir/{SESSION}.jsonl"),
                resume=f"cd '{folder}' && claude --resume {SESSION}",
            ),
        )

    def test_resume_uses_the_account_the_conversation_belongs_to(self):
        self.root = self.home / ".claude-work"
        self.settings(".claude-work")
        self.log(listing("init"))
        self.assertEqual(
            self.page()["conversation"]["resume"],
            f"cd {self.project} && "
            f"CLAUDE_CONFIG_DIR={self.root} claude --resume {SESSION}",
        )


class Isolation(Environment):
    def test_sidebar_only_gets_the_flag(self):
        self.settings()
        self.log(listing("init"))
        state = self.respond()
        self.assertNotIn("environment", state)
        self.assertIs(state["drift"], False)

    def test_broken_settings_do_not_break_the_panel(self):
        self.write(".claude/settings.json", "[]")
        self.write(".claude/.claude.json", dict(mcpServers=["a"], projects=3))
        self.write(".claude/plugins/installed_plugins.json", dict(plugins=[1]))
        self.log(listing("init"), tools("mcp__a__x"))
        state = self.respond(environment=True)
        self.assertEqual(state["status"], "ready")
        self.assertIn(state["environment"]["status"], ("recorded", "failed"))
        with patch.object(app.environment, "page", side_effect=TypeError):
            state = self.respond(environment=True)
        self.assertEqual((state["status"], state["drift"]), ("ready", False))
        self.assertEqual(state["environment"]["status"], "failed")


if __name__ == "__main__":
    os.umask(0o077)
    unittest.main()
