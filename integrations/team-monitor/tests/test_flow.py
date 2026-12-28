from pathlib import Path
import sys
import unittest

BASE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(BASE / "mods/team-monitor")]
import flow

NOW = 10_000_000
RUN = "run-20260101-000000-"


def run(suffix, role="implement", status="done", started=NOW - 60_000, **fields):
    return dict(
        dict(
            runId=RUN + suffix,
            role=role,
            model="opus",
            effort="medium",
            status=status,
            stats=dict(input=100, output=5, tools=2),
            partial=False,
            pending=False,
            startedAt=started,
            finishedAt=started + 1000,
        ),
        **fields,
    )


def entry(suffix, phase, outcome="done", verdict=None, tokens=50, duration=1000):
    return dict(
        phase=phase,
        runId=RUN + suffix,
        alias="opus",
        effort="medium",
        outcome=outcome,
        verdict=verdict,
        tokens=tokens,
        durationMs=duration,
    )


def workflow(status, history=(), queue=(), gate=None, **fields):
    queue = [dict(role=phase, phase=phase) for phase in queue]
    return dict(
        task="demo",
        workflow=dict(
            tier="standard",
            status=status,
            history=list(history),
            queue=queue,
            next=queue[0] if queue and status != "awaiting_approval" else None,
            **(gate or {}),
        ),
        **fields,
    )


def terminal(suffix, state="live", status="working"):
    return dict(
        address="t9",
        name="demo-worker",
        state=state,
        status=dict(state=status),
        argv=["wrapper", "/runs/" + RUN + suffix],
    )


def build(state, runs=(), terminals=(), updated=NOW - 60_000):
    return flow.build(state, list(runs), list(terminals), NOW, updated)


def states(result):
    return [(node["phase"], node["state"]) for node in result["nodes"]]


class Flow(unittest.TestCase):
    def test_planned(self):
        result = build(workflow("ready", queue=["implement", "test", "review"]))
        self.assertEqual(
            states(result),
            [("implement", "next"), ("test", "todo"), ("review", "todo")],
        )
        self.assertEqual((result["tokens"], result["status"]), (0, "ready"))

    def test_retry_is_merged_and_rejection_is_kept(self):
        history = [
            entry("a", "implement"),
            entry("b", "test", "needs_decision", "fail"),
            entry("c", "test", verdict="pass", tokens=None),
            entry("d", "review", verdict="request_changes"),
        ]
        result = build(
            workflow("ready", history, ["fix", "retest", "re-review"]),
            [run("c", "test")],
        )
        self.assertEqual(
            states(result),
            [
                ("implement", "done"),
                ("test", "done"),
                ("review", "rejected"),
                ("fix", "next"),
                ("retest", "todo"),
                ("re-review", "todo"),
            ],
        )
        test = result["nodes"][1]
        self.assertEqual(
            (test["attempts"], test["tokens"], test["elapsedMs"], test["partial"]),
            (2, 155, 2000, True),
        )
        self.assertEqual((result["tokens"], test["tools"]), (255, 2))

    def test_running_follows_the_terminal(self):
        state = workflow(
            "running", [entry("a", "implement")], ["test", "review"], runId=RUN + "b"
        )
        worker = run("b", "test", "running", pending=True, finishedAt=None)
        for terminals, expected in [
            ([terminal("b")], "running"),
            ([terminal("b", status="blocked")], "waiting"),
            ([terminal("b", state="finished")], "lost"),
            ([], "lost"),
        ]:
            result = build(state, [worker], terminals)
            self.assertEqual(
                states(result)[1:], [("test", expected), ("review", "todo")]
            )
            self.assertEqual(result["status"], expected)
        self.assertEqual(
            build(state, [worker], [terminal("b")])["nodes"][1]["terminal"], "t9"
        )
        starting = dict(worker, startedAt=NOW - 1000)
        self.assertEqual(build(state, [starting])["status"], "running")

    def test_running_before_the_run_directory_exists(self):
        state = workflow("running", queue=["implement"], runId=RUN + "a", alias="opus")
        result = build(state, updated=NOW - 1000)
        self.assertEqual(states(result), [("implement", "running")])
        self.assertEqual(result["nodes"][0]["model"], "opus")
        self.assertEqual(build(state)["status"], "lost")

    def test_delivered_but_never_advanced(self):
        state = workflow("running", queue=["implement", "test"], runId=RUN + "a")
        self.assertEqual(build(state, [run("a")])["status"], "lost")
        recent = run("a", started=NOW - 5000)
        self.assertEqual(build(state, [recent])["status"], "running")

    def test_paused(self):
        asked = [entry("a", "implement", "needs_decision")]
        result = build(workflow("paused", asked, ["implement", "test"]))
        self.assertEqual(states(result), [("implement", "paused"), ("test", "todo")])
        invalid = [entry("a", "review")]
        result = build(workflow("paused", invalid, ["review"]))
        self.assertEqual(states(result), [("review", "paused")])
        budget = build(workflow("paused", [entry("a", "implement")], ["test"]))
        self.assertEqual(states(budget), [("implement", "done"), ("test", "paused")])

    def test_approval_sits_between_planning_and_implementation(self):
        pending = dict(approval="pending", decisions=[])
        given = dict(approval="given", decisions=[dict(kind="approve", phase="plan")])
        plan = entry("a", "plan")
        steps = ["implement", "review"]
        self.assertEqual(
            states(build(workflow("ready", [], ["plan", *steps], pending))),
            [
                ("plan", "next"),
                ("approval", "todo"),
                ("implement", "todo"),
                ("review", "todo"),
            ],
        )
        waiting = build(workflow("awaiting_approval", [plan], steps, pending))
        self.assertEqual(waiting["status"], "awaiting_approval")
        self.assertEqual(
            states(waiting),
            [
                ("plan", "done"),
                ("approval", "awaiting"),
                ("implement", "todo"),
                ("review", "todo"),
            ],
        )
        self.assertEqual(
            states(build(workflow("ready", [plan], steps, given)))[1:3],
            [("approval", "done"), ("implement", "next")],
        )
        repaired = [
            plan,
            entry("b", "implement"),
            entry("c", "review", verdict="fail"),
            entry("d", "fix"),
        ]
        self.assertEqual(
            [
                phase
                for phase, _ in states(build(workflow("approved", repaired, [], given)))
            ],
            ["plan", "approval", "implement", "review", "fix"],
        )

    def test_accepted_difference_is_not_drawn_as_rejected(self):
        history = [
            entry("a", "review", verdict="request_changes"),
            entry("b", "re-review", verdict="request_changes"),
        ]
        decisions = [
            dict(kind="fix", phase="review", runId=RUN + "a", reason="再修"),
            dict(kind="accept", phase="re-review", runId=RUN + "b", reason="可以"),
        ]
        result = build(workflow("approved", history, [], dict(decisions=decisions)))
        self.assertEqual(
            states(result), [("review", "rejected"), ("re-review", "accepted")]
        )
        self.assertNotIn("再修", str(result))

    def test_dispatches_without_a_workflow(self):
        state = dict(task="demo", outcome="running")
        first = run("a", "search", started=NOW - 60_000, finishedAt=NOW - 30_000)
        second = run("b", "search", started=NOW - 59_000, finishedAt=NOW - 20_000)
        third = run("c", "discuss", started=NOW - 10_000)
        result = build(state, [third, second, first])
        self.assertEqual(
            [(node["phase"], node["parallel"]) for node in result["nodes"]],
            [("search", False), ("search", True), ("discuss", False)],
        )
        self.assertEqual((result["status"], result["tier"]), ("done", None))
        self.assertEqual(result["tokens"], 315)

    def stall(self, status, *terminals, updated=NOW - 60_000, delivered=None):
        state = workflow(status, queue=["test"], runId=RUN + "a")
        return flow.stall(state, list(terminals), NOW, updated, delivered)

    def test_stall_ignores_flows_that_are_moving_or_finished(self):
        self.assertIsNone(self.stall("approved"))
        self.assertIsNone(self.stall("running", terminal("a")))
        self.assertIsNone(self.stall("running", terminal("a", status="blocked")))
        self.assertIsNone(self.stall("running", updated=NOW - 1000))
        self.assertIsNone(self.stall("running", delivered=NOW - 1000))

    def test_stall_reports_why_the_flow_stopped(self):
        for status in ("ready", "paused", "blocked", "awaiting_approval"):
            self.assertEqual(self.stall(status), status)
        self.assertEqual(self.stall("running"), "lost")
        self.assertEqual(self.stall("running", terminal("a", state="exited")), "lost")
        self.assertEqual(
            self.stall("running", terminal("a"), delivered=NOW - 60_000), "lost"
        )

    def test_stopped_phase_after_the_queue_is_cleared(self):
        done = workflow("blocked", history=[entry("a", "re-review")])["workflow"]
        self.assertEqual(flow.stopped_phase(done), "re-review")
        self.assertEqual(
            flow.stopped_phase(workflow("ready", queue=["test"])["workflow"]), "test"
        )

    def test_stopped_phase_while_waiting_for_the_user_to_approve(self):
        waiting = workflow("awaiting_approval", [entry("a", "plan")], ["implement"])
        self.assertEqual(flow.stopped_phase(waiting["workflow"]), "approval")

    def retired(self, state, minutes, runs=(), terminals=()):
        updated = NOW - minutes * 60_000
        return build(state, runs, terminals, updated)["retired"]

    def test_finished_flow_retires_after_half_an_hour(self):
        approved = workflow("approved", [entry("a", "review", verdict="approve")])
        self.assertFalse(self.retired(approved, 30))
        self.assertTrue(self.retired(approved, 31))
        for status in ("done", "request_changes", "failed"):
            dispatch = [run("a", "review", status)]
            self.assertFalse(self.retired(dict(task="demo"), 30, dispatch), status)
            self.assertTrue(self.retired(dict(task="demo"), 31, dispatch), status)

    def test_flow_that_needs_the_user_or_is_moving_never_retires(self):
        month = 30 * 24 * 60
        gate = dict(approval="required")
        history = [entry("a", "implement")]
        for state in (
            workflow("awaiting_approval", history, ["implement"], gate),
            workflow("paused", history, ["review"], reason="needs_decision"),
            workflow("blocked", history),
        ):
            self.assertFalse(self.retired(state, month), state["workflow"]["status"])
        running = workflow("running", history, ["review"], runId=RUN + "b")
        worker = run("b", "review", "running", pending=True, finishedAt=None)
        for status in ("working", "blocked"):
            shown = [terminal("b", status=status)]
            self.assertFalse(self.retired(running, month, [worker], shown), status)

    def test_abandoned_flow_retires_after_a_day(self):
        day = 24 * 60
        ready = workflow("ready", queue=["implement"])
        lost = workflow("running", queue=["implement"], runId=RUN + "a", alias="opus")
        for state in (ready, lost):
            self.assertFalse(self.retired(state, day))
            self.assertTrue(self.retired(state, day + 1))

    def test_order_puts_active_first(self):
        flows = [
            dict(status="blocked", updatedAt=3),
            dict(status="running", updatedAt=1),
            dict(status="approved", updatedAt=2),
        ]
        self.assertEqual([f["updatedAt"] for f in flow.order(flows)], [1, 3, 2])


if __name__ == "__main__":
    unittest.main()
