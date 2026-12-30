import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { terminalName, waitsForUser } from '../../../src/executor/agent-runner.ts';
import { accountOf } from '../../../src/executor/accounts.ts';
import { findExecutable, pathForProjects } from '../../../src/executor/executable.ts';
import { untrustedFolders } from '../../../src/executor/folder-trust.ts';
import { hasSubmitted } from '../../../src/executor/interactive-claude.ts';
import { runReportSchema } from '../../../src/executor/run-report.ts';
import type { RunResult } from '../../../src/executor/run-result.ts';
import { HcTerminalHost, type TerminalHost } from '../../../src/executor/terminal-host.ts';
import { judgeRun } from '../../../src/executor/verdict.ts';
import { canonical } from '../../../src/workspace/canonical.ts';
import { isRole } from './config.ts';
import { judge, type Gate } from './gate.ts';
import { isHeld } from './lock.ts';
import { ownStagesFile, ownSteps, type OwnStage, type OwnStep } from './own-stages.ts';
import {
  dispatchedAt,
  dispatchesOf,
  findTask,
  jobsOf,
  readRun,
  readTasks,
  recordFile,
  refresh,
  runFolder,
  runIdsOf,
  unreadableTask,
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
/** 看的程式會一直重問，一個終端機問不到就先當成無法確認，不讓整份清單跟著等。 */
const LOOK_TIMEOUT_MS = 3000;

type Terminals = Pick<TerminalHost, 'status'>;
type SettledStatus = 'done' | 'changes_requested' | 'needs_decision' | 'paused' | 'failed';
type LiveStatus = 'running' | 'waiting_permission' | 'unknown' | 'lost';
/** started 是主對話自己在做。程式只知道開始了，看不出做完沒有。 */
type TaskStatus = SettledStatus | LiveStatus | 'ready' | 'awaiting_approval' | 'started';
type StageStatus = SettledStatus | LiveStatus | 'accepted' | 'pending' | 'started';

/** 連不上 Herdr 時每次都查不到，由呼叫端標成無法確認。 */
function terminalHost(): Terminals {
  try {
    return new HcTerminalHost(findExecutable('hc', pathForProjects()), 'none', LOOK_TIMEOUT_MS);
  } catch (error) {
    return { status: () => Promise.reject(error) };
  }
}

/** none 是終端機不在：還沒開、已經交付或斷掉了，要看派工的程式還在不在才分得出來。 */
type Sighting = Exclude<LiveStatus, 'lost'> | 'none';

async function look(terminals: Terminals, { spec, directory, result }: Run): Promise<Sighting> {
  if (result) return 'none';
  try {
    const terminal = await terminals.status(terminalName(spec));
    if (terminal.state !== 'live') return 'none';
    const submitted = hasSubmitted(directory);
    const untrusted = submitted ? () => [] : await untrustedFolders(spec, directory);
    const waits = waitsForUser(terminal, directory, submitted, untrusted);
    return waits ? 'waiting_permission' : 'running';
  } catch {
    return 'unknown';
  }
}

type Look = ReturnType<typeof readRun> & { seen: Sighting };

interface Observation {
  record: TaskRecord;
  /** 正在執行的每一次派工。同一次輸出只看一次，任務和階段的狀態才會一致。 */
  looks: Map<string, Look>;
  /** 派工的程式還在。 */
  held: boolean;
}

/**
 * 紀錄、終端機和鎖分開讀，中途可能剛好交付。紀錄變了就重看一次，不拿新舊混在一起的判斷。
 * 重看時只沿用還在執行的，已經換下來的要重讀它的結果。
 */
async function observe(
  record: TaskRecord,
  terminals: Terminals,
  earlier: Observation['looks'] = new Map(),
): Promise<Observation> {
  if (record.state.outcome !== 'running') return { record, looks: new Map(), held: false };
  const running = jobsOf(record).flatMap(({ runId }) => runId ?? []);
  const looks = new Map(
    await Promise.all(
      running.map(async (runId): Promise<[string, Look]> => {
        const known = earlier.get(runId);
        if (known?.run) return [runId, known];
        const read = readRun(record.dir, runId);
        return [runId, { ...read, seen: read.run ? await look(terminals, read.run) : 'none' }];
      }),
    ),
  );
  const held = isHeld(join(record.dir, 'active'), record.state.task);
  const latest = refresh(record);
  if (latest.text !== record.text) return observe(latest, terminals, looks);
  return { record, looks, held };
}

interface Conclusion {
  status: SettledStatus;
  verdict: string | null;
  reason: string | null;
}

/** 做完的一次派工算什麼結果，判斷方式和流程的關卡相同。 */
function settle(
  role: string | undefined,
  job: Pick<Job, 'outcome' | 'reason' | 'report' | 'verdict'>,
) {
  const conclude = (status: SettledStatus, reason?: string, verdict = job.verdict): Conclusion => ({
    status,
    verdict: verdict ?? null,
    reason: reason ?? null,
  });
  if (job.outcome === 'needs_decision') return conclude('needs_decision');
  if (job.outcome !== 'done') return conclude('failed', job.reason);
  const { data: report } = runReportSchema.safeParse(job.report);
  if (!report) {
    const rejected = job.verdict === 'request_changes' || job.verdict === 'fail';
    return conclude(rejected ? 'changes_requested' : 'done');
  }
  const judgement = role && isRole(role) && judge(role, report);
  if (!judgement) return conclude('done');
  if ('problem' in judgement) return conclude('paused', judgement.problem, judgement.verdict);
  const status = judgement.rejected ? 'changes_requested' : 'done';
  return conclude(status, undefined, judgement.verdict);
}

/** 記下來的結論優先，因為結果檔可能在結案之後才寫好或不見。沒記的細節才從結果檔補。 */
function settleRun(role: string | undefined, saved: Job | undefined, result: RunResult | null) {
  const judged = judgeRun(result, { state: 'missing' }, role);
  if (!saved?.outcome) return settle(role, judged);
  return settle(role, saved.outcome === judged.outcome ? { ...judged, ...saved } : saved);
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

function statusOf(observation: Observation): { status: TaskStatus; reason: string | null } {
  const { record, looks, held } = observation;
  const { state, gate } = record;
  if (state.outcome === 'running') {
    const seen = new Set([...looks.values()].map(({ seen: sighting }) => sighting));
    const live = LIVE_URGENCY.find((status) => seen.has(status));
    return { status: live ?? (held ? 'running' : 'lost'), reason: null };
  }
  if (gate && gate.status !== 'running')
    return { status: FLOW_STATUS[gate.status], reason: gate.reason ?? null };
  const settled = jobsOf(record).map((job) => settle(job.role ?? state.role, job));
  return settled.sort((a, b) => URGENCY.indexOf(a.status) - URGENCY.indexOf(b.status))[0]!;
}

/** 派工屬於哪個階段。平行派出去的角色不同，階段一樣。流程的 fix 這類名稱不是角色，看角色。 */
function stageOfJob(phase: string | undefined, role: string | undefined) {
  const name = phase && isRole(phase) ? phase : role;
  return name === 'e2e' ? 'final-check' : name;
}

/** 主對話在最後一次派工之後自己做的階段。Worker 還在跑，或流程由 begin 控制時，以派工的紀錄為準。 */
function currentOwnStep(record: TaskRecord): OwnStep | undefined {
  const { dir, own, gate, state, dispatchUpdatedAt } = record;
  if (!own.length || gate || state.outcome === 'running') return;
  const runIds = dispatchesOf(dir, record);
  const [latest] = jobsOf(record);
  const stage = stageOfJob(latest?.phase ?? state.phase, latest?.role ?? state.role);
  // 只看最後一次派工之後的，之前派了什麼不影響。
  const stages = runIds.map((_, index) => (index === runIds.length - 1 ? stage : undefined));
  const step = ownSteps(own, runIds, stages).at(-1);
  if (step?.position !== runIds.length) return;
  return !dispatchUpdatedAt || Date.parse(step.last.at) > +dispatchUpdatedAt ? step : undefined;
}

const sessionOf = ({ session, provider = 'unknown' }: OwnStage) =>
  session ? { id: session, provider } : null;

/** 最近在做這件任務的主對話。 */
function conversationOf(record: TaskRecord) {
  const current = currentOwnStep(record);
  if (current) return sessionOf(current.last);
  const latest = runIdsOf(record.dir).at(-1);
  const commander = latest ? readRun(record.dir, latest).run?.spec.team?.commander : undefined;
  const id = commander?.sessionId ?? record.gate?.owner;
  return id ? { id, provider: commander?.provider ?? 'unknown' } : null;
}

function summarize(observation: Observation) {
  const { record, looks } = observation;
  const { id, dir, project, state, gate, updatedAt, own } = record;
  const runIds = runIdsOf(dir);
  const current = currentOwnStep(record);
  const { status, reason } = current
    ? { status: 'started' as const, reason: null }
    : statusOf(observation);
  // 派工的時間只到秒，不能拿來比誰先，看主對話第一次記的時候派過工沒有。
  const [firstOwn] = own;
  const firstRun = firstOwn ? firstOwn.after[0] : runIds[0];
  const startedAt = firstRun ? dispatchedAt(firstRun) : firstOwn?.at;
  return {
    id,
    task: state.task,
    profile: state.profile,
    project,
    session: conversationOf(record),
    kind: gate ? 'flow' : 'dispatch',
    tier: gate?.tier ?? null,
    status,
    phase: gate
      ? (gate.next?.phase ?? gate.history.at(-1)?.phase ?? null)
      : ((current ? phaseOf(current.last) : (state.phase ?? state.role)) ?? null),
    reason,
    tokenBudget: gate?.tokenBudget ?? null,
    terminals: [...looks.values()].flatMap(({ run, seen }) =>
      run && seen !== 'none' ? terminalName(run.spec) : [],
    ),
    startedAt: startedAt ?? null,
    updatedAt: updatedAt.toISOString(),
  };
}

const daysSchema = z.coerce.number().positive();

function isInside(folder: string, project: string | null) {
  if (project === null) return false;
  const path = relative(folder, canonical(project));
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

interface ListFilter {
  profile?: string;
  folder?: string;
  days?: string;
  conversation?: string;
  /** 連同每件任務的階段一起給，看的程式就不用一件一件查。 */
  stages: boolean;
}

/** 所有帳號和專案的任務，最近動過的在前面。 */
export async function listTasks(filter: ListFilter) {
  if (filter.profile !== undefined) accountOf(filter.profile);
  const { success, data: days } = daysSchema.safeParse(filter.days ?? DEFAULT_DAYS);
  if (!success) throw Error('--days 要大於 0');
  const folder = filter.folder === undefined ? undefined : canonical(filter.folder);
  const { tasks: records, unreadable } = readTasks({
    since: Date.now() - days * DAY_MS,
    profile: filter.profile,
    includes: (project) => folder === undefined || isInside(folder, project),
  });
  const { conversation } = filter;
  const isWanted = (session: { id: string } | null) =>
    conversation === undefined || session?.id === conversation;
  const terminals = terminalHost();
  const summaries = await Promise.all(
    records.map(async (record) => {
      if (record.isOwnDamaged) unreadable.push(ownStagesFile(record.dir));
      try {
        // 先篩一次，不去問別段對話的終端機。問的時候可能剛好換人接手，所以問完再看一次。
        if (!isWanted(conversationOf(record))) return [];
        const observation = await observe(record, terminals);
        const task = summarize(observation);
        if (!isWanted(task.session)) return [];
        if (!filter.stages) return task;
        const { stages, unreadable: broken } = stagesOf(observation, false);
        unreadable.push(...broken);
        return { ...task, approval: approvalOf(observation), stages };
      } catch {
        // 格式看起來對，內容卻判斷不了，也算讀不到，不能讓其他任務跟著列不出來。
        unreadable.push(recordFile(record.dir));
        return [];
      }
    }),
  );
  const tasks = summaries.flat().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {
    version: VERSION,
    generatedAt: new Date().toISOString(),
    tasks,
    unreadable: [...new Set(unreadable)],
  };
}

interface Stage {
  runId: string | null;
  phase: string | null;
  role: string | null;
  /** 和 route 的 executor 同樣的意思：主對話自己做，或派給 Worker。 */
  executor: 'commander' | 'team';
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
  executor: 'team',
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

/** 指示還沒寫好或不見了，就用流程紀錄裡有的。 */
function describe(runId: string, saved: Job | undefined, run: Run | undefined): Stage {
  const { spec, result } = run ?? {};
  const worker = spec?.team?.worker;
  const role = worker?.role ?? saved?.role ?? null;
  const { input_tokens: input = null, output_tokens: output = null } = result?.usage ?? {};
  return {
    ...UNTOUCHED,
    runId,
    phase: worker?.phase ?? saved?.phase ?? role,
    role,
    provider: spec?.provider ?? saved?.provider ?? null,
    model: spec?.model ?? saved?.model ?? null,
    alias: worker?.model ?? saved?.alias ?? null,
    effort: spec?.effort ?? saved?.effort ?? null,
    terminal: spec ? terminalName(spec) : (saved?.terminalName ?? null),
    startedAt: result?.started_at ?? dispatchedAt(runId),
    finishedAt: result?.finished_at ?? null,
    tokens: input === null && output === null ? null : { input, output },
  };
}

/** 停住的那一步要重做時，排在最前面的就是它自己，已經列在做過的裡面。 */
function upcoming(gate: Gate, last: Stage | undefined) {
  const isListed =
    gate.status === 'running' ||
    (gate.status === 'paused' && last !== undefined && last.phase === gate.queue[0]?.phase);
  return isListed ? gate.queue.slice(1) : gate.queue;
}

/** 名稱和派出去的一樣，看的程式才不用認兩套。 */
const phaseOf = ({ stage }: OwnStage) => (stage === 'final-check' ? 'e2e' : stage);

function describeOwn({ first }: OwnStep): Stage {
  const { at, provider } = first;
  return {
    ...UNTOUCHED,
    phase: phaseOf(first),
    role: phaseOf(first),
    executor: 'commander',
    status: 'done',
    provider: provider && provider !== 'unknown' ? provider : null,
    startedAt: at,
  };
}

function stagesOf({ record, looks, held }: Observation, full: boolean) {
  const { dir, gate, state } = record;
  const jobs = jobsOf(record).flatMap(({ runId, ...job }) => (runId ? [{ ...job, runId }] : []));
  const history = gate?.history ?? [];
  const accepted = new Set(
    gate?.decisions.filter(({ kind }) => kind === 'accept').map(({ runId }) => runId),
  );
  const unreadable = record.isOwnDamaged ? [ownStagesFile(dir)] : [];
  const dispatched: Stage[] = [];
  const stageOfRuns: (string | undefined)[] = [];
  const runIds = dispatchesOf(dir, record);
  for (const [index, runId] of runIds.entries()) {
    const job = jobs.find((entry) => entry.runId === runId);
    const saved = job ?? history.find((entry) => entry.runId === runId);
    const look: Look = looks.get(runId) ?? { ...readRun(dir, runId), seen: 'none' };
    const { run, unreadable: isBroken, seen } = look;
    if (isBroken || (!run && !saved)) unreadable.push(runFolder(dir, runId));
    if (!run && !saved) continue;
    const stage = describe(runId, saved, run);
    stageOfRuns[index] = stageOfJob(stage.phase ?? undefined, stage.role ?? undefined);
    if (full)
      Object.assign(stage, {
        brief: run?.spec.prompt ?? null,
        report: run?.result?.report ?? null,
      });
    const isPending = job && state.outcome === 'running' && !run?.result;
    if (isPending) {
      dispatched[index] = { ...stage, status: seen !== 'none' ? seen : held ? 'running' : 'lost' };
      continue;
    }
    const isSettled = state.outcome !== 'running' || !job;
    try {
      const conclusion = settleRun(
        stage.role ?? undefined,
        isSettled ? saved : undefined,
        run?.result ?? null,
      );
      dispatched[index] = {
        ...stage,
        ...conclusion,
        ...(accepted.has(saved?.runId) && { status: 'accepted' }),
      };
    } catch {
      unreadable.push(runFolder(dir, runId));
    }
  }
  const extra = full ? { brief: null, report: null } : {};
  const own = ownSteps(record.own, runIds, stageOfRuns);
  const stages = [...runIds, null].flatMap((_, index) => [
    ...own
      .filter(({ position }) => position === index)
      .map((step) => ({ ...describeOwn(step), ...extra })),
    ...(dispatched[index] ? [dispatched[index]] : []),
  ]);
  const last = stages.at(-1);
  if (last?.executor === 'commander' && !gate) last.status = 'started';
  const waiting = gate ? upcoming(gate, dispatched.findLast(Boolean)) : [];
  return {
    stages: [
      ...stages,
      ...waiting.map(({ role, phase }): Stage => ({ ...UNTOUCHED, ...extra, role, phase })),
    ],
    unreadable,
  };
}

const approvalOf = ({ record: { gate } }: Observation) => gate?.approval ?? null;

/** 一件任務的每個階段。簡報、回報全文和決定的原因要 full 才給，因為看的程式可能把內容送到別的地方。 */
export async function showTask(id: string, full: boolean) {
  const found = findTask(id);
  try {
    const observation = await observe(found, terminalHost());
    const { gate } = observation.record;
    const { stages, unreadable } = stagesOf(observation, full);
    return {
      version: VERSION,
      generatedAt: new Date().toISOString(),
      task: summarize(observation),
      approval: approvalOf(observation),
      decisions: (gate?.decisions ?? []).map(({ kind, phase, at, reason }) => ({
        kind,
        phase,
        at,
        ...(full && { reason: reason ?? null }),
      })),
      stages,
      unreadable,
    };
  } catch {
    throw unreadableTask(found.dir);
  }
}
