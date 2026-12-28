from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(BASE / "mods/team-monitor")]
import collector as app
import quota

NOW = 1_800_000_000_000
STATUSLINE = app.STATUSLINE
MINUTE = 60_000


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat()


def used(result):
    return [(item["minutes"], item["used"]) for item in result["windows"]]


class Quota(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.statusline = self.home / "statusline.json"
        (self.home / ".cache/team-monitor").mkdir(parents=True)
        for name, value in (("HOME", self.home), ("STATUSLINE", self.statusline)):
            patcher = patch.object(app, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.write(
            ".config/claude-team/accounts.json",
            dict(
                personal=dict(claude="~/.claude", codex="~/.codex"),
                work=dict(claude="~/.claude-work", codex="~/.codex-work"),
            ),
        )

    def write(self, path, value):
        path = self.home / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value if isinstance(value, str) else json.dumps(value))
        return path

    def claude_file(self, path, percent, at=NOW, **usage):
        five = dict(utilization=percent, resets_at=iso(NOW + 60 * MINUTE))
        self.write(
            path,
            dict(
                oauthAccount=dict(emailAddress="private"),
                cachedUsageUtilization=dict(
                    fetchedAtMs=at, utilization=dict(five_hour=five, **usage)
                ),
            ),
        )

    def claude(self, name):
        return quota.claude(self.home / name, self.home, app.claude_store())

    def test_claude_picks_the_latest_record_of_each_account(self):
        self.claude_file(".claude-work/.claude.json", 17)
        self.claude_file(".claude.json", 2, NOW - MINUTE)
        self.claude_file(".claude/.claude.json", 9)
        self.assertEqual(used(self.claude(".claude-work")), [(300, 17)])
        self.assertEqual(used(self.claude(".claude")), [(300, 9)])
        self.assertEqual(self.claude(".claude-missing")["windows"], [])
        self.assertNotIn("private", json.dumps(self.claude(".claude")))

    def test_statusline_only_counts_for_its_own_account(self):
        extra = dict(
            is_enabled=True,
            utilization=58.4,
            used_credits=17529,
            monthly_limit=30000,
            decimal_places=2,
            currency="USD",
        )
        self.claude_file(".claude-work/.claude.json", 17, NOW, extra_usage=extra)
        self.claude_file(".claude/.claude.json", 9)
        self.write_statusline(".claude-work", 23, NOW + MINUTE)
        work = self.claude(".claude-work")
        self.assertEqual(used(work), [(300, 23), (None, 58)])
        self.assertEqual(
            (work["windows"][1]["spent"], work["at"]), (175.29, NOW + MINUTE)
        )
        self.assertEqual(used(self.claude(".claude")), [(300, 9)])

    def write_statusline(
        self, account, percent, at, resets=NOW + 60 * MINUTE, **session
    ):
        limit = dict(used_percentage=percent, resets_at=resets / 1000)
        self.write(
            "statusline.json",
            dict(
                session,
                transcript_path=str(self.home / account / "projects/x/a.jsonl"),
                rate_limits=dict(five_hour=limit),
            ),
        )
        os.utime(self.statusline, (at / 1000, at / 1000))
        app.track_claude()

    def test_readme_statusline_is_private_and_written_where_the_panel_reads(self):
        readme = (BASE / "README.md").read_text()
        script = readme.split("```sh\n#!/usr/bin/env bash\n")[1].split("```")[0]
        (self.home / ".cache/team-monitor").rmdir()
        for value in ("first", "it's $(touch pwned) %s"):
            done = subprocess.run(
                ["/bin/bash", "-c", "umask 022\n" + script],
                input=json.dumps(dict(session_id=value)),
                env=dict(HOME=str(self.home), PATH="/usr/bin:/bin"),
                cwd=self.home,
                capture_output=True,
                text=True,
            )
            self.assertEqual((done.returncode, done.stdout, done.stderr), (0, "", ""))
            written = self.home / STATUSLINE.relative_to(Path.home())
            self.assertEqual(json.loads(written.read_text()), dict(session_id=value))
            self.assertEqual(written.stat().st_mode & 0o777, 0o600)
        self.assertEqual(written.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual([p.name for p in written.parent.iterdir()], [written.name])
        self.assertFalse((self.home / "pwned").exists())

    def test_accounts_sharing_the_statusline_keep_their_own_numbers(self):
        self.claude_file(".claude-work/.claude.json", 17)
        self.write_statusline(".claude-work", 28, NOW + MINUTE)
        self.write_statusline(".claude", 1, NOW + 2 * MINUTE)
        self.assertEqual(used(self.claude(".claude-work")), [(300, 28)])
        self.assertEqual(used(self.claude(".claude")), [(300, 1)])
        self.write_statusline("elsewhere", 99, NOW + 3 * MINUTE)
        self.assertEqual(used(self.claude(".claude-work")), [(300, 28)])
        self.claude_file(".claude-work/.claude.json", 31, NOW + 4 * MINUTE)
        self.assertEqual(used(self.claude(".claude-work")), [(300, 31)])

    def test_idle_session_rewriting_old_numbers_is_ignored(self):
        self.write_statusline(".claude", 7, NOW + MINUTE)
        self.write_statusline(".claude", 2, NOW + 2 * MINUTE)
        claude = self.claude(".claude")
        self.assertEqual((used(claude), claude["at"]), ([(300, 7)], NOW + MINUTE))
        self.write_statusline(".claude", 1, NOW + 4 * MINUTE, NOW + 300 * MINUTE)
        self.assertEqual(used(self.claude(".claude")), [(300, 1)])

    def test_usage_that_dropped_in_the_same_window_follows_a_later_lookup(self):
        self.write_statusline(".claude", 32, NOW + MINUTE)
        self.claude_file(".claude/.claude.json", 18, NOW + 3 * MINUTE)
        claude = self.claude(".claude")
        self.assertEqual((used(claude), claude["at"]), ([(300, 18)], NOW + 3 * MINUTE))

    def reply(self, session, percent, minute, api_ms):
        self.write_statusline(
            ".claude",
            percent,
            NOW + minute * MINUTE,
            session_id=session,
            cost=dict(total_api_duration_ms=api_ms),
        )
        return used(self.claude(".claude"))

    def test_usage_that_dropped_in_the_same_window_follows_a_new_reply(self):
        self.assertEqual(self.reply("a", 32, 1, 100), [(300, 32)])
        self.assertEqual(self.reply("a", 20, 2, 200), [(300, 20)])

    def test_idle_session_cannot_bring_back_the_number_before_the_drop(self):
        self.reply("idle", 32, 1, 900)
        self.reply("a", 32, 2, 100)
        self.assertEqual(self.reply("a", 20, 3, 200), [(300, 20)])
        self.assertEqual(self.reply("idle", 32, 4, 900), [(300, 20)])

    def test_reply_of_unknown_age_only_counts_when_higher(self):
        self.reply("late", 5, 1, 100)
        self.reply("a", 30, 2, 100)
        self.assertEqual(self.reply("first seen", 6, 3, 100), [(300, 30)])
        # 新回覆可能在第 1 到第 9 分鐘之間，分不出是不是比第 2 分鐘的 30% 晚
        self.assertEqual(self.reply("late", 8, 9, 200), [(300, 30)])
        self.assertEqual(self.reply("late", 9, 10, 300), [(300, 9)])

    def test_session_whose_api_time_restarts_still_counts(self):
        self.reply("a", 10, 1, 500)
        self.assertEqual(self.reply("a", 20, 2, 50), [(300, 20)])

    def test_numbers_saved_by_the_previous_version_stay_until_a_later_one(self):
        window = dict(minutes=300, used=32, resetsAt=NOW + 60 * MINUTE)
        saved = {str(self.home / ".claude"): dict(at=NOW, windows=[window])}
        self.write(".cache/team-monitor/claude-usage.json", saved)
        self.assertEqual(self.reply("a", 20, 1, 100), [(300, 32)])
        self.assertEqual(self.reply("a", 20, 2, 200), [(300, 20)])

    def test_saved_sessions_are_private_and_do_not_pile_up(self):
        for index in range(quota.KEPT_SESSIONS + 5):
            self.reply(str(index), 1, index, 100)
        store = app.claude_store()
        sessions = json.loads(store.read_text())[str(self.home / ".claude")]["sessions"]
        self.assertEqual(len(sessions), quota.KEPT_SESSIONS)
        self.assertNotIn("0", sessions)
        self.assertEqual(store.stat().st_mode & 0o777, 0o600)

    def test_window_that_has_not_started_replaces_the_previous_one(self):
        self.write_statusline(".claude", 90, NOW, NOW + MINUTE)
        self.claude_file(".claude/.claude.json", 0, NOW + 2 * MINUTE)
        config = json.loads((self.home / ".claude/.claude.json").read_text())
        usage = config["cachedUsageUtilization"]["utilization"]
        usage["five_hour"]["resets_at"] = None
        self.write(".claude/.claude.json", config)
        self.assertEqual(used(self.claude(".claude")), [(300, 0)])

    def rollout(self, name, at, *limits):
        rows = [
            dict(timestamp=iso(at), payload=dict(rate_limits=limit)) for limit in limits
        ]
        text = "".join(json.dumps(row) + "\n" for row in rows)
        return self.write(
            ".codex/sessions/2026/01/01/rollout-" + name + ".jsonl",
            "x" * quota.TAIL_BYTES + "\n" + text + '{"rate_limits": broken\n',
        )

    def test_codex_reads_the_last_snapshot(self):
        limit = dict(used_percent=43.0, window_minutes=300, resets_at=NOW / 1000 + 60)
        week = dict(used_percent=32.4, window_minutes=10080, resets_at=NOW / 1000 + 90)
        self.rollout("old", NOW - MINUTE, dict(primary=dict(limit, used_percent=1)))
        self.rollout(
            "new",
            NOW,
            dict(primary=dict(limit, used_percent=40)),
            dict(primary=week, secondary=limit),
            dict(primary=None, secondary=None),
        )
        result = quota.codex(self.home / ".codex")
        self.assertEqual(used(result), [(300, 43), (10080, 32)])
        self.assertEqual(
            (result["at"], result["windows"][0]["resetsAt"]), (NOW, NOW + MINUTE)
        )
        self.assertEqual(quota.codex(self.home / ".codex-work")["windows"], [])

    def test_expired_windows_are_marked(self):
        entries = [
            dict(
                windows=[
                    dict(resetsAt=NOW),
                    dict(resetsAt=NOW + 1),
                    dict(resetsAt=None),
                ]
            )
        ]
        quota.settle(entries, NOW)
        self.assertEqual(
            [w["expired"] for w in entries[0]["windows"]], [True, False, False]
        )

    def test_unknown_format_only_loses_the_quota(self):
        self.claude_file(
            ".claude/.claude.json", 9, extra_usage=dict(is_enabled=True, utilization=5)
        )
        entry = app.account_quota("claude", "personal")
        self.assertEqual((entry["failed"], entry["windows"]), (True, []))

    def payload(self, remaining=0.89):
        bucket = dict(
            window="5h", remaining_fraction=remaining, reset_time="2027-01-15T07:10:17Z"
        )
        groups = [
            dict(name="Gemini Models", buckets=[bucket, dict(window="monthly")]),
            dict(
                name="Claude and GPT models",
                buckets=[dict(window="weekly", remaining_fraction=1)],
            ),
        ]
        return json.dumps(dict(command=dict(data=dict(groups=groups))))

    def test_agy_is_asked_only_when_needed(self):
        cache = self.home / "agy.json"
        ask = lambda now=NOW, **options: quota.agy(cache, self.home, now, **options)
        with patch.object(quota, "agy_executable", return_value="agy"), patch.object(
            quota.subprocess, "run"
        ) as run:
            run.return_value.stdout = self.payload()
            self.assertEqual(ask(), [])
            run.assert_not_called()
            groups = ask(ask=True)
            self.assertEqual(
                [(g["account"], used(g)) for g in groups],
                [("Gemini", [(300, 11)]), ("Claude and GPT", [(10080, 0)])],
            )
            ask(NOW + MINUTE, ask=True)
            self.assertEqual(run.call_count, 1)
            ask(NOW + MINUTE, ask=True, refresh=True)
            self.assertEqual(run.call_count, 2)
            run.return_value.stdout = "Please sign in"
            stale = ask(NOW + 9 * MINUTE, ask=True)
            self.assertEqual(run.call_count, 3)
            self.assertEqual(
                (stale[0]["failed"], stale[0]["at"], used(stale[0])),
                (True, NOW + MINUTE, [(300, 11)]),
            )
            ask(NOW + 10 * MINUTE, ask=True)
            self.assertEqual(run.call_count, 3)

    def test_agy_is_hidden_when_not_installed(self):
        with patch.object(quota, "agy_executable", return_value=None):
            self.assertEqual(
                quota.agy(self.home / "agy.json", self.home, NOW, ask=True), []
            )

    def test_agy_group_follows_the_model(self):
        groups = [dict(account="Gemini"), dict(account="Claude and GPT")]
        pick = lambda model: quota.current_agy(groups, model)["account"]
        self.assertEqual(pick("claude-opus-5-5"), "Claude and GPT")
        self.assertEqual((pick("Gemini Neon"), pick(None)), ("Gemini", "Gemini"))
        self.assertIsNone(quota.current_agy([], "gemini"))


if __name__ == "__main__":
    unittest.main()
