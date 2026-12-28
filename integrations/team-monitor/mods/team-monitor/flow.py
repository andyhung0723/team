"""Turn one Team task's records into the nodes the panel draws. Never expose briefs or reports."""

RESULTS = {
    "done": "done",
    "approve": "done",
    "pass": "done",
    "request_changes": "rejected",
    "fail": "rejected",
    "failed": "failed",
    "needs_decision": "paused",
}
ACTIVE = ("running", "waiting")
# state.json 比派工紀錄和終端機早出現，這段時間內先視為啟動中
STARTUP_MS = 30_000
MINUTE_MS = 60_000
DAY_MS = 24 * 60 * MINUTE_MS
# 多久沒動就從側欄收起。沒列出的狀態代表正在跑或在等使用者，不收
RETIRE_MS = {
    "approved": 30 * MINUTE_MS,
    "done": 30 * MINUTE_MS,
    "rejected": 30 * MINUTE_MS,
    "failed": 30 * MINUTE_MS,
    "ready": DAY_MS,
    "lost": DAY_MS,
}


def find_terminal(terminals, run_id, name):
    for entry in terminals:
        if entry.get("state") != "live":
            continue
        if name and entry.get("name") == name:
            return entry
        if run_id and any(run_id in arg for arg in entry.get("argv") or []):
            return entry
    return {}


def live_state(terminal, started, now):
    if not terminal:
        return "running" if now - started < STARTUP_MS else "lost"
    blocked = (terminal.get("status") or {}).get("state") == "blocked"
    return "waiting" if blocked else "running"


def used(run):
    return run["stats"]["input"] + run["stats"]["output"]


def run_node(run, terminals, now, name=None):
    terminal = find_terminal(terminals, run["runId"], name)
    pending = run["pending"]
    return dict(
        phase=run["role"],
        model=run["model"],
        effort=run["effort"],
        state=(
            live_state(terminal, run["startedAt"], now)
            if pending
            else RESULTS.get(run["status"], "paused")
        ),
        tokens=used(run),
        tools=run["stats"]["tools"],
        partial=run["partial"],
        elapsedMs=0 if pending else run["finishedAt"] - run["startedAt"],
        startedAt=run["startedAt"],
        finishedAt=run["finishedAt"],
        terminal=terminal.get("address"),
        attempts=1,
        parallel=False,
    )


def history_node(entry, runs, terminals):
    run = runs.get(entry["runId"])
    recorded = entry.get("tokens")
    known = used(run) if run and recorded is None else recorded or 0
    status = entry["outcome"]
    if status == "done":
        status = entry.get("verdict") or status
    return dict(
        phase=entry["phase"],
        model=entry["alias"],
        effort=entry["effort"],
        state=RESULTS.get(status, "paused"),
        tokens=known,
        tools=run["stats"]["tools"] if run else 0,
        partial=recorded is None,
        elapsedMs=entry.get("durationMs") or 0,
        startedAt=run and run["startedAt"],
        finishedAt=run and run["finishedAt"],
        terminal=find_terminal(
            terminals, entry["runId"], entry.get("terminalName")
        ).get("address"),
        attempts=1,
        parallel=False,
    )


def planned_node(phase, state):
    return dict(
        phase=phase,
        model=None,
        effort=None,
        state=state,
        tokens=0,
        tools=0,
        partial=False,
        elapsedMs=0,
        startedAt=None,
        finishedAt=None,
        terminal=None,
        attempts=0,
        parallel=False,
    )


def append(nodes, node):
    """同一階段的重試併成一個節點，用量與時間累加。"""
    previous = nodes[-1] if nodes else None
    if not previous or previous["phase"] != node["phase"]:
        nodes.append(node)
        return
    nodes[-1] = dict(
        node,
        tokens=previous["tokens"] + node["tokens"],
        tools=previous["tools"] + node["tools"],
        partial=previous["partial"] or node["partial"],
        elapsedMs=previous["elapsedMs"] + node["elapsedMs"],
        attempts=previous["attempts"] + node["attempts"],
    )


def current_node(state, runs, terminals, now, updated):
    phase = state["workflow"]["next"]["phase"]
    run = runs.get(state.get("runId"))
    if run:
        return run_node(run, terminals, now, state.get("terminalName"))
    node = planned_node(phase, live_state({}, updated, now))
    return dict(
        node,
        model=state.get("alias"),
        effort=state.get("effort"),
        startedAt=updated,
        attempts=1,
    )


def accepted_runs(workflow):
    return {
        decision.get("runId")
        for decision in workflow.get("decisions") or []
        if decision["kind"] == "accept"
    }


def workflow_nodes(state, runs, terminals, now, updated):
    workflow = state["workflow"]
    accepted = accepted_runs(workflow)
    nodes = []
    for entry in workflow["history"]:
        node = history_node(entry, runs, terminals)
        if entry["runId"] in accepted:
            node["state"] = "accepted"
        append(nodes, node)
    done = len(nodes)
    queue = [stage["phase"] for stage in workflow["queue"]]
    if queue and workflow["status"] == "running":
        append(nodes, current_node(state, runs, terminals, now, updated))
        queue = queue[1:]
    elif queue and workflow["status"] == "paused":
        if nodes and nodes[-1]["phase"] == queue[0]:
            nodes[-1]["state"] = (
                "failed" if nodes[-1]["state"] == "failed" else "paused"
            )
        else:
            nodes.append(planned_node(queue[0], "paused"))
        queue = queue[1:]
    elif queue:
        waiting = workflow["status"] == "awaiting_approval"
        nodes.append(planned_node(queue[0], "todo" if waiting else "next"))
        queue = queue[1:]
    nodes += [planned_node(phase, "todo") for phase in queue]
    return with_approval(workflow, nodes, done)


def with_approval(workflow, nodes, done):
    """核准不是一次派工，紀錄裡沒有，補在實作前面。改版前的任務沒有核准這一步。"""
    approval = workflow.get("approval")
    if not approval:
        return nodes
    state = "done" if approval == "given" else "todo"
    if workflow["status"] == "awaiting_approval":
        state = "awaiting"
    phases = [node["phase"] for node in nodes]
    at = phases.index("implement") if "implement" in phases else done
    return nodes[:at] + [planned_node("approval", state)] + nodes[at:]


def dispatch_nodes(runs, terminals, now, name):
    nodes = []
    for run in runs:
        node = run_node(run, terminals, now, name)
        if nodes:
            end = nodes[-1]["finishedAt"]
            node["parallel"] = end is None or node["startedAt"] < end
        nodes.append(node)
    return nodes


def build(state, task_runs, terminals, now, updated):
    workflow = state.get("workflow")
    runs = sorted(task_runs, key=lambda run: run["runId"])
    if workflow:
        nodes = workflow_nodes(
            state, {run["runId"]: run for run in runs}, terminals, now, updated
        )
        status = workflow["status"]
        if status == "running":
            current = [node for node in nodes if node["state"] != "todo"][-1]
            ended = current["finishedAt"]
            if current["state"] in ("waiting", "lost"):
                status = current["state"]
            elif ended and now - ended > STARTUP_MS:
                # Worker 已交付，但 CLI 沒有把流程往下推
                status = "lost"
    else:
        nodes = dispatch_nodes(
            runs, terminals, now, state.get("terminalName") if len(runs) == 1 else None
        )
        states = [node["state"] for node in nodes]
        status = next((s for s in ("waiting", "running") if s in states), states[-1])
    return dict(
        task=state["task"],
        tier=workflow and workflow["tier"],
        status=status,
        reason=workflow and workflow.get("reason"),
        budget=workflow and workflow.get("tokenBudget"),
        tokens=sum(node["tokens"] for node in nodes),
        partial=any(node["partial"] for node in nodes),
        updatedAt=updated,
        retired=now - updated > RETIRE_MS.get(status, float("inf")),
        nodes=nodes,
    )


def stall(state, terminals, now, updated, delivered):
    """流程還沒結束卻沒有 Worker 在處理時，回傳停住的狀態。delivered 是目前這次派工的交付時間。"""
    status = state["workflow"]["status"]
    if status == "approved":
        return None
    if status != "running":
        return status
    if delivered:
        return "lost" if now - delivered > STARTUP_MS else None
    current = find_terminal(terminals, state.get("runId"), state.get("terminalName"))
    return "lost" if live_state(current, updated, now) == "lost" else None


def stopped_phase(workflow):
    if workflow["status"] == "awaiting_approval":
        return "approval"
    if workflow.get("next"):
        return workflow["next"]["phase"]
    return workflow["history"][-1]["phase"] if workflow["history"] else None


def order(flows):
    return sorted(
        flows,
        key=lambda flow: (flow["status"] in ACTIVE, flow["updatedAt"]),
        reverse=True,
    )
