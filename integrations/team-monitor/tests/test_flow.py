from datetime import datetime, timezone
from pathlib import Path
import sys
import unittest

BASE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(BASE / "mods/team-monitor")]
import flow

NOW = 1_767_225_600_000  # 2026-01-01T00:00:00Z
MINUTE = 60_000


def iso(at):
    moment = datetime.fromtimestamp(at / 1000, timezone.utc)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def stage(phase, status="done", run=None, started=NOW - 10 * MINUTE, **fields):
    """`list --stages` 的一個階段。"""
    pending = status == "pending"
    return dict(
        dict(
            runId=run,
            phase=phase,
            role=phase,
            executor="team",
            status=status,
            alias=None if pending else "opus",
            effort=None if pending else "medium",
            terminal=None,
            startedAt=None if pending else iso(started),
            finishedAt=None if pending else iso(started + MINUTE),
            tokens=None if pending else dict(input=40, output=10),
        ),
        **fields,
    )


def own(phase, status="done"):
    return stage(
        phase,
        status,
        executor="commander",
        alias=None,
        effort=None,
        finishedAt=None,
        tokens=None,
    )


def task(status, *stages, kind="flow", updated=NOW - MINUTE, **fields):
    return dict(
        dict(
            id="personal/abc/demo",
            task="demo",
            kind=kind,
            tier="standard" if kind == "flow" else None,
            status=status,
            phase=None,
            reason=None,
            tokenBudget=None,
            updatedAt=iso(updated),
            approval=None,
            stages=list(stages),
        ),
        **fields,
    )


def run(identity, **fields):
    """面板自己從紀錄算的用量。"""
    return dict(
        dict(
            runId=identity,
            stats=dict(input=100, output=5, tools=2),
            partial=False,
            startedAt=NOW - 10 * MINUTE,
            finishedAt=NOW - 9 * MINUTE,
        ),
        **fields,
    )


def build(entry, *runs, terminals=None):
    return flow.build(entry, {r["runId"]: r for r in runs}, terminals or {}, NOW)


def states(result):
    return [(node["phase"], node["state"]) for node in result["nodes"]]


class Flow(unittest.TestCase):
    def test_planned(self):
        todo = [stage(p, "pending") for p in ("implement", "test", "review")]
        result = build(task("ready", *todo, phase="implement"))
        self.assertEqual(
            states(result),
            [("implement", "next"), ("test", "pending"), ("review", "pending")],
        )
        self.assertEqual((result["tokens"], result["status"]), (0, "ready"))
        self.assertEqual(result["nodes"][0]["attempts"], 0)

    def test_status_is_what_team_says(self):
        for status in ("waiting_permission", "lost", "unknown", "something-new"):
            entry = task(status, stage("implement"), stage("review", status, "b"))
            result = build(entry)
            self.assertEqual(result["status"], status)
            self.assertEqual(states(result)[1], ("review", status))

    def test_retry_is_merged_and_rejection_is_kept(self):
        result = build(
            task(
                "ready",
                stage("implement", run="a"),
                stage("test", "needs_decision", "b"),
                stage("test", "done", "c", tokens=None),
                stage("review", "changes_requested", "d"),
                *(stage(p, "pending") for p in ("fix", "retest", "re-review")),
                phase="fix",
            ),
            run("c"),
        )
        self.assertEqual(
            states(result),
            [
                ("implement", "done"),
                ("test", "done"),
                ("review", "changes_requested"),
                ("fix", "next"),
                ("retest", "pending"),
                ("re-review", "pending"),
            ],
        )
        test = result["nodes"][1]
        self.assertEqual(
            (test["attempts"], test["tokens"], test["elapsedMs"], test["partial"]),
            (2, 155, 2 * MINUTE, False),
        )
        self.assertEqual((result["tokens"], test["tools"]), (255, 2))

    def test_only_attempts_of_a_worker_are_merged(self):
        """主對話先規劃，再用同一個 ID 建立流程。"""
        planned = [own("plan"), stage("plan", "pending"), stage("review", "pending")]
        result = build(task("ready", *planned, phase="plan"))
        self.assertEqual(
            [(n["phase"], n["state"], n["own"]) for n in result["nodes"]],
            [
                ("plan", "done", True),
                ("plan", "next", False),
                ("review", "pending", False),
            ],
        )
        self.assertEqual(result["nodes"][1]["attempts"], 0)
        again = task("ready", stage("test", "failed", "a"), stage("test", "pending"))
        self.assertEqual(
            states(build(dict(again, phase="test"))),
            [("test", "failed"), ("test", "next")],
        )
        taken = build(task("done", own("plan"), stage("plan", run="a")))
        self.assertEqual([n["own"] for n in taken["nodes"]], [True, False])

    def test_usage_comes_from_the_records_until_team_reports_it(self):
        running = stage("review", "running", "b", finishedAt=None, tokens=None)
        headless = run("b", stats=dict(input=0, output=0, tools=7), partial=True)
        (node,) = build(task("running", running), headless)["nodes"]
        self.assertEqual((node["tokens"], node["tools"]), (0, 7))
        self.assertTrue(node["partial"])
        self.assertEqual((node["elapsedMs"], node["startedAt"]), (0, NOW - 10 * MINUTE))
        (node,) = build(task("running", running))["nodes"]
        self.assertTrue(node["partial"])
        finished = stage("review", run="b")
        (node,) = build(task("done", finished))["nodes"]
        self.assertEqual((node["tokens"], node["partial"]), (50, False))

    def test_open_terminal_can_be_previewed(self):
        entry = task(
            "running",
            stage("implement", run="a", terminal="closed"),
            stage("review", "running", "b", terminal="open"),
        )
        nodes = build(entry, terminals={"open": "t9"})["nodes"]
        self.assertEqual([node["terminal"] for node in nodes], [None, "t9"])

    def test_paused(self):
        def paused(*stages, phase):
            return states(build(task("paused", *stages, phase=phase)))

        asked = stage("implement", "needs_decision", "a")
        self.assertEqual(
            paused(asked, stage("test", "pending"), phase="implement"),
            [("implement", "needs_decision"), ("test", "pending")],
        )
        broken = stage("implement", "failed", "a")
        self.assertEqual(paused(broken, phase="implement"), [("implement", "failed")])
        unclear = stage("review", "done", "a")
        self.assertEqual(paused(unclear, phase="review"), [("review", "paused")])
        self.assertEqual(
            paused(stage("implement"), stage("test", "pending"), phase="test"),
            [("implement", "done"), ("test", "paused")],
        )

    def test_approval_sits_between_planning_and_implementation(self):
        steps = [stage(p, "pending") for p in ("implement", "review")]
        planning = task(
            "ready",
            stage("plan", "pending"),
            *steps,
            approval="pending",
            phase="plan",
        )
        self.assertEqual(
            states(build(planning)),
            [
                ("plan", "next"),
                ("approval", "pending"),
                ("implement", "pending"),
                ("review", "pending"),
            ],
        )
        waiting = build(
            task("awaiting_approval", stage("plan"), *steps, approval="pending")
        )
        self.assertEqual(waiting["status"], "awaiting_approval")
        self.assertEqual(
            states(waiting),
            [
                ("plan", "done"),
                ("approval", "awaiting_approval"),
                ("implement", "pending"),
                ("review", "pending"),
            ],
        )
        given = task(
            "ready", stage("plan"), *steps, approval="given", phase="implement"
        )
        self.assertEqual(
            states(build(given))[1:3], [("approval", "done"), ("implement", "next")]
        )
        repaired = task(
            "done",
            stage("plan"),
            stage("implement"),
            stage("review", "changes_requested"),
            stage("fix"),
            approval="given",
        )
        self.assertEqual(
            [phase for phase, _ in states(build(repaired))],
            ["plan", "approval", "implement", "review", "fix"],
        )

    def test_approval_waits_for_the_implementation_of_the_flow(self):
        """主對話先動手做過，才用同一個 ID 建立流程。"""
        waiting = task(
            "awaiting_approval",
            own("implement"),
            stage("plan"),
            stage("implement", "pending"),
            approval="pending",
        )
        self.assertEqual(
            [phase for phase, _ in states(build(waiting))],
            ["implement", "plan", "approval", "implement"],
        )

    def test_tells_where_the_task_is(self):
        reading_ahead = task(
            "changes_requested",
            stage("review", "changes_requested"),
            own("implement", "started"),
            kind="dispatch",
            phase="review",
        )
        self.assertEqual(build(reading_ahead)["phase"], "review")
        waiting = task("awaiting_approval", stage("plan"), phase="plan")
        self.assertEqual(build(waiting)["phase"], "approval")

    def test_dispatches_without_a_workflow(self):
        at = NOW - 10 * MINUTE
        entry = task(
            "done",
            stage("search", run="a", started=at),
            stage("search", run="b", started=at + 1000),
            stage("discuss", run="c", started=at + 5 * MINUTE),
            kind="dispatch",
        )
        result = build(entry)
        self.assertEqual(
            [(node["phase"], node["parallel"]) for node in result["nodes"]],
            [("search", False), ("search", True), ("discuss", False)],
        )
        self.assertEqual((result["status"], result["tier"]), ("done", None))
        self.assertEqual(result["tokens"], 150)

    def test_dispatch_times_are_compared_with_the_recorded_ones(self):
        """Team 派工的時間只到秒，會早於同一秒結束的前一次。"""
        end = NOW - 9 * MINUTE + 500
        first = stage("search", run="a", finishedAt=iso(end))
        second = stage("review", "running", "b", started=end - 500, finishedAt=None)
        entry = task("running", first, second, kind="dispatch")
        recorded = run("b", startedAt=end + 200, finishedAt=None)
        self.assertFalse(build(entry, recorded)["nodes"][1]["parallel"])

    def test_stages_of_the_main_conversation(self):
        entry = task(
            "started",
            own("plan"),
            stage("implement", run="a"),
            own("review", "started"),
            kind="dispatch",
        )
        result = build(entry)
        self.assertEqual(
            [(n["phase"], n["state"], n["own"]) for n in result["nodes"]],
            [
                ("plan", "done", True),
                ("implement", "done", False),
                ("review", "started", True),
            ],
        )
        plan = result["nodes"][0]
        self.assertEqual((plan["tokens"], plan["partial"]), (0, False))
        self.assertEqual((plan["elapsedMs"], plan["model"]), (0, None))
        self.assertFalse(any(node["parallel"] for node in result["nodes"]))
        self.assertEqual((result["tokens"], result["partial"]), (50, False))

    def test_flow_without_any_stage_left_to_draw(self):
        """唯一的一次派工讀不到時，階段是空的。"""
        result = build(task("done", kind="dispatch"))
        self.assertEqual((result["nodes"], result["tokens"]), ([], 0))

    def test_stopped_phase(self):
        self.assertEqual(flow.stopped_phase(task("paused", phase="review")), "review")
        waiting = task("awaiting_approval", phase="plan")
        self.assertEqual(flow.stopped_phase(waiting), "approval")

    def retired(self, status, minutes, kind="flow"):
        entry = task(status, kind=kind, updated=NOW - minutes * MINUTE)
        return build(entry)["retired"]

    def test_finished_flow_retires_after_half_an_hour(self):
        for status in ("done", "changes_requested", "failed"):
            self.assertFalse(self.retired(status, 30), status)
            self.assertTrue(self.retired(status, 31), status)

    def test_flow_that_needs_the_user_or_is_moving_never_retires(self):
        month = 30 * 24 * 60
        for status in (
            "running",
            "waiting_permission",
            "awaiting_approval",
            "needs_decision",
            "paused",
            "unknown",
        ):
            self.assertFalse(self.retired(status, month), status)

    def test_abandoned_flow_retires_after_a_day(self):
        day = 24 * 60
        for status in ("ready", "lost", "started"):
            self.assertFalse(self.retired(status, day), status)
            self.assertTrue(self.retired(status, day + 1), status)

    def test_order_puts_active_first(self):
        flows = [
            dict(status="needs_decision", updatedAt=3),
            dict(status="waiting_permission", updatedAt=1),
            dict(status="done", updatedAt=2),
        ]
        self.assertEqual([f["updatedAt"] for f in flow.order(flows)], [1, 3, 2])


if __name__ == "__main__":
    unittest.main()
