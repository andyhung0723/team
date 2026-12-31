"""Lay out one task of `list --stages` as the nodes the panel draws. Team decides the statuses."""

from datetime import datetime

ACTIVE = ("running", "waiting_permission")
# 沒有 Worker 在處理、也還沒做完。Worker 在等核准的另外通知
STOPPED = ("ready", "paused", "awaiting_approval", "needs_decision", "lost")
MINUTE_MS = 60_000
DAY_MS = 24 * 60 * MINUTE_MS
# 多久沒動就從側欄收起。沒列出的狀態代表正在跑或在等使用者，不收
RETIRE_MS = {
    "done": 30 * MINUTE_MS,
    "changes_requested": 30 * MINUTE_MS,
    "failed": 30 * MINUTE_MS,
    "ready": DAY_MS,
    "lost": DAY_MS,
    "started": DAY_MS,
}


def milliseconds(value):
    if not value:
        return None
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return int(moment.timestamp() * 1000)


def usage(stage, run):
    """用量頁算的比較即時，也有工具次數。這段對話沒有的派工才用 Team 記的。"""
    if run:
        stats = run["stats"]
        return dict(
            tokens=stats["input"] + stats["output"],
            tools=stats["tools"],
            partial=run["partial"],
        )
    tokens = stage["tokens"] or {}
    known = [tokens.get("input"), tokens.get("output")]
    return dict(
        tokens=sum(n or 0 for n in known),
        tools=0,
        partial=stage["runId"] is not None and None in known,
    )


def node_of(stage, runs, terminals):
    run = runs.get(stage["runId"])
    # Team 派工的時間只到秒，有紀錄就用紀錄的
    times = run or {
        key: milliseconds(stage[key]) for key in ("startedAt", "finishedAt")
    }
    started, finished = times["startedAt"], times["finishedAt"]
    # 還在跑的由畫面從開始時間往上加
    measured = started and finished and stage["status"] not in ACTIVE
    return dict(
        phase=stage["phase"],
        own=stage["executor"] == "commander",
        state=stage["status"],
        model=stage["alias"],
        effort=stage["effort"],
        **usage(stage, run),
        elapsedMs=finished - started if measured else 0,
        startedAt=started,
        finishedAt=finished,
        terminal=terminals.get(stage["terminal"]),
        attempts=0 if stage["status"] == "pending" else 1,
        parallel=False,
    )


def approval_node(state):
    return dict(
        phase="approval",
        own=False,
        state=state,
        model=None,
        effort=None,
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


def is_retry(previous, node):
    """兩次都派出去了才算重試。主對話做過的和還沒派的，各是一個節點。"""
    dispatched = all(n["attempts"] and not n["own"] for n in (previous, node))
    return dispatched and previous["phase"] == node["phase"]


def merge_retries(nodes):
    """同一階段的重試併成一個節點，用量與時間累加。"""
    merged = []
    for node in nodes:
        previous = merged[-1] if merged else None
        if not previous or not is_retry(previous, node):
            merged.append(node)
            continue
        merged[-1] = dict(
            node,
            tokens=previous["tokens"] + node["tokens"],
            tools=previous["tools"] + node["tools"],
            partial=previous["partial"] or node["partial"],
            elapsedMs=previous["elapsedMs"] + node["elapsedMs"],
            attempts=previous["attempts"] + node["attempts"],
        )
    return merged


def mark_position(task, nodes):
    """下一步是哪個、停在哪裡，寫在任務上，階段自己的狀態看不出來。"""
    if task["status"] == "ready":
        for node in nodes:
            if node["state"] == "pending":
                node["state"] = "next"
                return
    if task["status"] == "paused":
        for node in reversed(nodes):
            if node["phase"] == task["phase"]:
                if node["state"] in ("done", "pending"):
                    node["state"] = "paused"
                return


def with_approval(task, nodes):
    """核准不是一次派工，補在實作前面。不用核准的任務沒有這一步。"""
    if not task["approval"]:
        return nodes
    state = "done" if task["approval"] == "given" else "pending"
    if task["status"] == "awaiting_approval":
        state = "awaiting_approval"
    done = sum(node["attempts"] > 0 for node in nodes)
    steps = (
        i for i, n in enumerate(nodes) if n["phase"] == "implement" and not n["own"]
    )
    at = next(steps, done)
    return nodes[:at] + [approval_node(state)] + nodes[at:]


def flow_nodes(task, nodes):
    nodes = merge_retries(nodes)
    mark_position(task, nodes)
    return with_approval(task, nodes)


def mark_parallel(nodes):
    for previous, node in zip(nodes, nodes[1:]):
        if previous["own"] or node["own"]:
            continue
        end = previous["finishedAt"]
        node["parallel"] = end is None or node["startedAt"] < end
    return nodes


def build(task, runs, terminals, now):
    """runs 是用量頁算好的派工，terminals 是還開著的終端機，名稱對到位址。"""
    nodes = [node_of(stage, runs, terminals) for stage in task["stages"]]
    nodes = flow_nodes(task, nodes) if task["kind"] == "flow" else mark_parallel(nodes)
    updated = milliseconds(task["updatedAt"])
    return dict(
        id=task["id"],
        task=task["task"],
        tier=task["tier"],
        status=task["status"],
        phase=stopped_phase(task),
        reason=task["reason"],
        budget=task["tokenBudget"],
        tokens=sum(node["tokens"] for node in nodes),
        partial=any(node["partial"] for node in nodes),
        updatedAt=updated,
        retired=now - updated > RETIRE_MS.get(task["status"], float("inf")),
        nodes=nodes,
    )


def stopped_phase(task):
    return "approval" if task["status"] == "awaiting_approval" else task["phase"]


def order(flows):
    return sorted(
        flows,
        key=lambda flow: (flow["status"] in ACTIVE, flow["updatedAt"]),
        reverse=True,
    )
