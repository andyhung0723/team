import { join, sep } from 'node:path';
import { z } from 'zod';
import { terminalName } from '../../../src/executor/agent-runner.ts';
import { accountOf } from '../../../src/executor/accounts.ts';
import { findExecutable, pathForProjects } from '../../../src/executor/executable.ts';
import { waitingForPermission } from '../../../src/executor/interactive-claude.ts';
import { runReportSchema } from '../../../src/executor/run-report.ts';
import { HcTerminalHost, type TerminalHost } from '../../../src/executor/terminal-host.ts';
import { judgeRun } from '../../../src/executor/verdict.ts';
import { canonical } from '../../../src/workspace/canonical.ts';
import { isRole } from './config.ts';
import { judge, type Gate } from './gate.ts';
import { isHeld } from './lock.ts';
import {
  dispatchedAt,
  findTask,
  readRun,
  readRuns,
  readTasks,
  runIdsOf,
  type Job,
  type Run,
  type TaskRecord,
} from './records.ts';

/**
 * 給其他程式看進度用的格式，說明在 docs/progress.md。
 * 拿掉欄位或改變意思就加一，只加欄位不用。
 */
const VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 7;

type Terminals = Pick<TerminalHost, 'status'>;
type SettledStatus = 'done' | 'changes_requested' | 'needs_decision' | 'paused' | 'failed';
type LiveStatus = 'running' | 'waiting_permission' | 'unknown' | 'lost';
type TaskStatus = SettledStatus | LiveStatus | 'ready' | 'awaiting_approval';
type StageStatus = SettledStatus | LiveStatus | 'accepted' | 'pending';

const iso = (date: Date) => date.toISOString();
/** 連不上 Herdr 時每次都查不到，由呼叫端標成無法確認。 */
function terminalHost(): Terminals {
  try {
    return new HcTerminalHost(findExecutable('hc', pathForProjects()));
  } catch (error) {
    return { status: () => Promise.reject(error) };
  }
}

/** 還沒有結果的那一次執行。gone 是終端機已經不在，要看派工的程式還在不在才知道算不算斷掉。 */
async function watch(terminals: Terminals, { spec, directory }: Run) {
  try {
    const terminal = await terminals.status(terminalName(spec));
    if (terminal.state !== 'live') return 'gone';
    return terminal.blocked || waitingForPermission(directory) ? 'waiting_permission' : 'running';
  } catch {
    return 'unknown';
  }
}

type Outcome = Pick<Job, 'outcome' | 'reason' | 'report'>;

function settle(role: string | undefined, { outcome, reason, report }: Outcome) {
  const judged = (status: SettledStatus, detail?: string, verdict?: string) => ({
    status,
    reason: detail ?? null,
    verdict: verdict ?? null,
  });
  if (outcome === 'needs_decision') return judged('needs_decision');
  if (outcome !== 'done') return judged('failed', reason);
  // 改版前的紀錄不一定有回報，看不出結論就只算做完。
  const { data } = runReportSchema.safeParse(report);
  const judgement = data && role && isRole(role) && judge(role, data);
  if (!judgement) return judged('done');
  if ('problem' in judgement) return judged('paused', judgement.problem, judgement.verdict);
  return judged(judgement.rejected ? 'changes_requested' : 'done', undefined, judgement.verdict);
}

const FLOW_STATUS = {
  ready: 'ready',
  paused: 'paused',
  awaiting_approval: 'awaiting_approval',
  blocked: 'needs_decision',
  approved: 'done',
} as const satisfies Partial<Record<Gate['status'], TaskStatus>>;

/** 幾個 Worker 同時跑時，最需要使用者處理的排在前面。 */
const URGENCY: SettledStatus[] = [
  'failed',
  'needs_decision',
  'paused',
  'changes_requested',
  'done',
];
const LIVE_URGENCY = ['waiting_permission', 'running', 'unknown'] as const;

/** 任務現在的狀態。只有正在執行的才需要問 Herdr。 */
async function currently(record: TaskRecord, terminals: Terminals) {
  const { state, gate, dir } = record;
  const jobs = state.parallel ?? [state];
  if (state.outcome !== 'running') {
    if (gate && gate.status !== 'running')
      return { status: FLOW_STATUS[gate.status], reason: gate.reason ?? null, terminals: [] };
    const settled = jobs.map((job) => settle(job.role ?? state.role, job));
    const worst = URGENCY.map((status) => settled.find((job) => job.status === status)).find(
      (job) => job !== undefined,
    )!;
    return { status: worst.status, reason: worst.reason, terminals: [] };
  }
  const pending = jobs
    .flatMap(({ runId }) => (runId ? (readRun(join(dir, 'runs', runId)) ?? []) : []))
    .filter(({ result }) => !result);
  const watched = await Promise.all(
    pending.map(async (run) => ({
      name: terminalName(run.spec),
      state: await watch(terminals, run),
    })),
  );
  const live = LIVE_URGENCY.find((status) => watched.some(({ state }) => state === status));
  // 剛派出去、剛交付，終端機都不在，但派工的程式還在處理。
  const status = live ?? (isHeld(join(dir, 'active'), state.task) ? 'running' : 'lost');
  return {
    status,
    reason: null,
    terminals: watched.filter(({ state }) => state !== 'gone').map(({ name }) => name),
  };
}

async function summarize(record: TaskRecord, terminals: Terminals) {
  const { id, dir, project, state, gate, updatedAt } = record;
  const runIds = runIdsOf(dir);
  const latest = runIds.length ? readRun(join(dir, 'runs', runIds.at(-1)!)) : undefined;
  const commander = latest?.spec.team?.commander;
  const owner = commander?.sessionId ?? gate?.owner;
  const now = await currently(record, terminals);
  return {
    id,
    task: state.task,
    profile: state.profile,
    project,
    session: owner ? { id: owner, provider: commander?.provider ?? 'unknown' } : null,
    kind: gate ? 'flow' : 'dispatch',
    tier: gate?.tier ?? null,
    status: now.status as TaskStatus,
    phase: gate
      ? (gate.next?.phase ?? gate.history.at(-1)?.phase ?? null)
      : (state.phase ?? state.role ?? null),
    reason: now.reason,
    terminals: now.terminals,
    startedAt: runIds[0] ? dispatchedAt(runIds[0]) : null,
    updatedAt: iso(updatedAt),
  };
}

const daysSchema = z.coerce.number().positive();

interface Stage {
  runId: string | null;
  phase: string | null;
  role: string | null;
  status: StageStatus;
  verdict: string | null;
  reason: string | null;
  provider: string | null;
  model: string | null;
  alias: string | null;
  effort: string | null;
  terminal: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  tokens: { input: number | null; output: number | null } | null;
  brief?: string | null;
  report?: unknown;
}

const UNTOUCHED: Stage = {
  runId: null,
  phase: null,
  role: null,
  status: 'pending',
  verdict: null,
  reason: null,
  provider: null,
  model: null,
  alias: null,
  effort: null,
  terminal: null,
  startedAt: null,
  finishedAt: null,
  tokens: null,
};

/** 所有帳號和專案的任務，最近動過的在前面。 */
export async function listTasks(filter: { profile?: string; folder?: string; days?: string }) {
  if (filter.profile !== undefined) accountOf(filter.profile);
  const { success, data: days } = daysSchema.safeParse(filter.days ?? DEFAULT_DAYS);
  if (!success) throw Error('--days 要大於 0');
  const since = Date.now() - days * DAY_MS;
  const folder = filter.folder === undefined ? undefined : canonical(filter.folder);
  const isInside = (project: string | null) =>
    !folder || (project !== null && (canonical(project) + sep).startsWith(folder + sep));

  const { tasks: records, unreadable } = readTasks(since, filter.profile);
  const terminals = terminalHost();
  const tasks = await Promise.all(
    records
      .filter(({ project }) => isInside(project))
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .map((record) => summarize(record, terminals)),
  );
  return { version: VERSION, generatedAt: iso(new Date()), tasks, unreadable };
}

/** 一件任務的每個階段。簡報、回報全文和決定的原因要 full 才給，因為看的程式可能把內容送到別的地方。 */
export async function showTask(id: string, full: boolean) {
  const record = findTask(id);
  const { dir, gate, state } = record;
  const terminals = terminalHost();
  const { runs, unreadable } = readRuns(dir);
  const current = new Set((state.parallel ?? [state]).map(({ runId }) => runId));
  const isActive = state.outcome === 'running' && isHeld(join(dir, 'active'), state.task);
  const accepted = new Set(
    gate?.decisions.filter(({ kind }) => kind === 'accept').map(({ runId }) => runId),
  );

  async function stageOf(run: Run): Promise<Stage> {
    const { spec, result } = run;
    const { role, phase = role, model: alias } = spec.team?.worker ?? {};
    const { input_tokens: input = null, output_tokens: output = null } = result?.usage ?? {};
    const about = {
      ...UNTOUCHED,
      runId: spec.run_id,
      phase: phase ?? null,
      role: role ?? null,
      provider: spec.provider,
      model: spec.model,
      alias: alias ?? null,
      effort: spec.effort,
      terminal: terminalName(spec),
      startedAt: result?.started_at ?? dispatchedAt(spec.run_id),
      finishedAt: result?.finished_at ?? null,
      tokens: input === null && output === null ? null : { input, output },
      ...(full && { brief: spec.prompt, report: result?.report ?? null }),
    };
    if (!result) {
      const seen = await watch(terminals, run);
      const active = isActive && current.has(spec.run_id);
      return { ...about, status: seen !== 'gone' ? seen : active ? 'running' : 'lost' };
    }
    const settled = settle(role, judgeRun(result, { state: 'missing' }, role));
    return { ...about, ...settled, ...(accepted.has(spec.run_id) && { status: 'accepted' }) };
  }

  const waiting = gate?.status === 'running' ? gate.queue.slice(1) : (gate?.queue ?? []);
  const upcoming = waiting.map(({ role, phase }): Stage => ({
    ...UNTOUCHED,
    phase,
    role,
    ...(full && { brief: null, report: null }),
  }));
  return {
    version: VERSION,
    generatedAt: iso(new Date()),
    task: await summarize(record, terminals),
    approval: gate?.approval ?? null,
    decisions: (gate?.decisions ?? []).map(({ kind, phase, at, reason }) => ({
      kind,
      phase,
      at,
      ...(full && { reason: reason ?? null }),
    })),
    stages: [...(await Promise.all(runs.map(stageOf))), ...upcoming],
    unreadable,
  };
}
