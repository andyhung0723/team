from pathlib import Path
import json
import os
import shutil
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE / "mods/team-monitor"))
import progress

TEAM = BASE.parents[1] / "skills/team/scripts/team.ts"


def task(status):
    return dict(id="personal/abc/demo", status=status)


class ProgressTest(unittest.TestCase):
    """假的 team.ts 每次執行就記一筆，印出 answer.json 的內容。"""

    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.records = self.home / ".local/share/claude-team/personal/projects/abc/demo"
        self.records.mkdir(parents=True)
        self.touch("state.json", 1)
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.script = self.home / "team.ts"
        self.script.write_text(
            "import { appendFileSync, readFileSync } from 'node:fs';\n"
            "const home = process.env.HOME;\n"
            "appendFileSync(home + '/calls', process.argv.slice(2).join(' ') + '\\n');\n"
            "process.stdout.write(readFileSync(home + '/answer.json', 'utf8'));\n"
        )
        self.link = self.home / "team.json"
        self.connect(node=[shutil.which("node")], script=str(self.script))
        config = patch.object(progress, "LINK", self.link)
        config.start()
        self.addCleanup(config.stop)
        self.clock = 1000.0
        clock = patch.object(progress.time, "time", lambda: self.clock)
        clock.start()
        self.addCleanup(clock.stop)
        self.answer(task("done"))

    def connect(self, **link):
        self.link.write_text(json.dumps(link))

    def answer(self, *tasks, version=1):
        value = dict(version=version, tasks=list(tasks), unreadable=[])
        (self.home / "answer.json").write_text(json.dumps(value))

    def touch(self, name, at):
        path = self.records / name
        path.touch()
        os.utime(path, (at, at))

    def ask(self, *args):
        return progress.tasks(self.db, self.home, *args)

    def calls(self):
        path = self.home / "calls"
        return path.read_text().splitlines() if path.exists() else []

    def refuse(self):
        with self.assertRaises(progress.Unavailable) as caught:
            self.ask()
        return str(caught.exception)

    def test_asks_team_for_the_tasks(self):
        self.assertEqual(self.ask("--days", "1"), [task("done")])
        self.assertEqual(self.calls(), ["list --days 1"])

    def test_does_not_ask_again_while_nothing_changes(self):
        for _ in range(3):
            self.assertEqual(self.ask(), [task("done")])
            self.clock += 60
        self.assertEqual(len(self.calls()), 1)

    def test_asks_again_when_a_record_changes(self):
        self.ask()
        (self.records / "runs/run-1").mkdir(parents=True)
        for name in (
            "state.json",
            "stages.ndjson",
            "active",
            "runs/run-1/spec.json",
            "runs/run-1/result.json",
        ):
            before = len(self.calls())
            self.touch(name, 2)
            self.ask()
            self.ask()
            self.assertEqual(len(self.calls()), before + 1, name)

    def test_asks_again_when_another_task_appears(self):
        self.ask()
        other = self.records.with_name("other")
        other.mkdir()
        (other / "state.json").touch()
        self.ask()
        self.assertEqual(len(self.calls()), 2)

    def test_asks_every_time_while_a_worker_is_open(self):
        for status in ("running", "waiting_permission", "unknown"):
            self.answer(task("done"), task(status))
            self.touch("state.json", self.clock)
            before = len(self.calls())
            for _ in range(3):
                self.ask()
                self.clock += 2
            self.assertEqual(len(self.calls()), before + 3, status)

    def test_views_that_ask_together_share_one_answer(self):
        self.answer(task("running"))
        self.ask()
        self.clock += 0.5
        self.ask()
        self.assertEqual(len(self.calls()), 1)

    def test_settled_tasks_are_read_again_after_an_hour(self):
        """超過 7 天的要消失，Team 更新後判斷也可能不同，這兩種都不會動到紀錄。"""
        self.ask()
        self.clock += 3601
        self.ask()
        self.assertEqual(len(self.calls()), 2)

    def test_every_question_has_its_own_answer(self):
        self.ask("--days", "1")
        self.answer(task("ready"))
        self.assertEqual(self.ask("--days", "7"), [task("ready")])
        self.assertEqual(self.ask("--days", "1"), [task("done")])

    def test_old_answers_are_dropped(self):
        self.ask("--days", "1")
        self.clock += 3 * 24 * 3600
        self.ask("--days", "7")
        rows = self.db.execute("SELECT COUNT(*) FROM progress").fetchone()
        self.assertEqual(rows, (1,))

    def test_uses_the_first_node_that_still_exists(self):
        gone = str(self.home / "gone/node")
        self.connect(node=[gone, shutil.which("node")], script=str(self.script))
        self.assertEqual(self.ask(), [task("done")])

    def test_says_what_to_do_when_node_or_team_is_gone(self):
        gone = str(self.home / "gone")
        self.connect(node=[gone], script=str(self.script))
        self.assertRegex(self.refuse(), "Node.*install.py")
        self.connect(node=[shutil.which("node")], script=gone)
        self.assertRegex(self.refuse(), "Team.*install.py")
        self.link.unlink()
        self.assertRegex(self.refuse(), "install.py")

    def test_passes_on_why_team_failed_and_tries_again(self):
        good = self.script.read_text()
        self.script.write_text("console.error('壞在這裡'); process.exitCode = 1;")
        self.assertIn("壞在這裡", self.refuse())
        self.script.write_text(good)
        self.assertEqual(self.ask(), [task("done")])

    def test_finds_the_reason_in_a_crash(self):
        """Node 當掉時先印程式碼和堆疊，最後一行是版本號。"""
        self.script.write_text("import 'package-that-is-not-installed';")
        reason = self.refuse()
        self.assertIn("package-that-is-not-installed", reason)
        self.assertNotIn("Node.js v", reason)

    def test_an_answer_it_cannot_read_is_a_failure(self):
        self.answer(version=2)
        self.assertIn("install.py", self.refuse())
        (self.home / "answer.json").write_text("not json")
        self.assertTrue(self.refuse())
        (self.home / "answer.json").write_text("[]")
        self.assertTrue(self.refuse())

    def test_gives_up_on_a_team_that_never_answers(self):
        self.script.write_text("setInterval(() => {}, 1000);")
        with patch.object(progress, "TIMEOUT", 0.5):
            self.assertIn("沒有回應", self.refuse())

    def test_reads_the_real_team(self):
        self.connect(node=[shutil.which("node")], script=str(TEAM))
        own = dict(stage="plan", at="2026-01-01T00:00:00.000Z", after=[], session="me")
        (self.records / "state.json").unlink()
        (self.records / "stages.ndjson").write_text(json.dumps(own) + "\n")
        self.assertEqual(self.ask("--conversation=someone-else"), [])
        (found,) = self.ask("--conversation=me", "--stages")
        self.assertEqual((found["task"], found["status"]), ("demo", "started"))
        self.assertEqual([s["phase"] for s in found["stages"]], ["plan"])


if __name__ == "__main__":
    unittest.main()
