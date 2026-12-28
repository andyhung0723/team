import { rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { accountOf } from '../../../src/executor/accounts.ts';
import { untrustedFolders } from '../../../src/executor/folder-trust.ts';
import { hasSubmitted } from '../../../src/executor/interactive-claude.ts';
import { RunDirectory } from '../../../src/executor/run-directory.ts';
import type { StartedRun } from '../../../src/executor/agent-runner.ts';
import type { RunId } from '../../../src/executor/run-spec.ts';
import { recordsRoot } from '../../../src/executor/team-mode.ts';
import { canonical } from '../../../src/workspace/canonical.ts';
import { shellQuote } from '../../../src/workspace/shell-quote.ts';
import { save, type Role } from './config.ts';
import { advance, type Gate } from './gate.ts';

/** 一次派工，記在 state.json。斷掉之後靠這份紀錄接回來。 */
export interface Job {
  task: string;
  profile: string;
  role: Role;
  phase: string;
  runId: RunId;
  provider: string;
  model: string;
  alias: string;
  effort: string;
  runtime: 'interactive' | 'headless';
  approval?: string;
}

const TRUST_CHOICES: Partial<Record<string, [cli: string, choice: string]>> = {
  agy: ['agy', 'Yes, I trust this folder'],
  claude: ['Claude', '「Yes」開頭的那一項'],
  codex: ['Codex', 'Trust and continue'],
};

async function remindToTrust({ provider, profile }: Job, { directory, terminalName }: StartedRun) {
  const run = new RunDirectory(directory);
  const spec = run.findSpec();
  const choice = TRUST_CHOICES[provider];
  if (!spec || !choice) return;
  const untrusted = (await untrustedFolders(spec, run))();
  if (!untrusted.length) return;
  const folders = [...new Set(untrusted.map(lastingFolder))];
  const [cli, option] = choice;
  console.error(
    `${cli} 還沒信任 ${folders.join('、')}，Worker 停在信任畫面。請使用者在 Herdr 打開 ${terminalName}，選 ${option}，選完會自動繼續，不用重派。`,
  );
  if (provider === 'claude') {
    const account = shellQuote(accountOf(profile).claude);
    console.error(
      [
        '這樣選可能只算這一次。要以後都不問，請使用者自己在每個資料夾開一次 Claude，選信任再離開：',
        ...folders.map(
          (folder) => `cd ${shellQuote(folder)} && CLAUDE_CONFIG_DIR=${account} claude`,
        ),
      ].join('\n'),
    );
  }
}

/** 長簡報的資料夾每次都不同，信任它沒有用，要信任放紀錄的那一層。 */
function lastingFolder(folder: string) {
  const root = canonical(recordsRoot());
  return folder.startsWith(root + sep) ? root : folder;
}

/** 等 Worker 交付，整理成要記下來的結果。剛派的和接回來的都走這裡。 */
export async function receive(dir: string, job: Job, run: StartedRun, resumed: boolean) {
  const { role, provider, model, runtime } = job;
  console.error('hc attach ' + run.terminalName);
  const [{ verdict, result, terminalClosed }] = await Promise.all([
    run.completion,
    remindToTrust(job, run),
  ]);
  if (role === 'discuss' && verdict.outcome !== 'failed') {
    if (result?.session_id)
      save(dir, 'discussion.json', {
        model,
        id: result.session_id,
        runtime,
        terminalName: runtime === 'interactive' ? run.terminalName : undefined,
      });
    else if (!resumed) rmSync(join(dir, 'discussion.json'), { force: true });
  }
  if (verdict.outcome === 'failed') {
    console.error('hc read --lines 100 ' + run.terminalName);
    if (
      provider === 'claude' &&
      job.approval === 'auto' &&
      !hasSubmitted(new RunDirectory(run.directory))
    )
      console.error('Claude 若無法使用 auto mode，可改用 --approval manual 重試');
  }
  return {
    ...job,
    terminalName: run.terminalName,
    terminalClosed,
    ...verdict,
    resumed,
    tokens:
      result?.usage?.input_tokens != null && result.usage.output_tokens != null
        ? result.usage.input_tokens + result.usage.output_tokens
        : null,
    durationMs: result ? Date.parse(result.finished_at) - Date.parse(result.started_at) : null,
    permission_denials: result?.permission_denials ?? [],
    ...(role === 'discuss' && {
      resumable: Boolean(resumed || (verdict.outcome !== 'failed' && result?.session_id)),
    }),
  };
}

export function undelivered(job: Job, error: unknown) {
  return {
    ...job,
    outcome: 'failed' as const,
    detail: String(error),
    tokens: null,
    durationMs: null,
    resumed: false,
  };
}

type Delivery = Awaited<ReturnType<typeof receive>> | ReturnType<typeof undelivered>;

/** 記下結果，有流程的就往下一步走。 */
export function settle(dir: string, gate: Gate | undefined, deliveries: Delivery[]) {
  const [single] = deliveries;
  if (!single) throw Error('沒有要記錄的派工');
  const { task, profile, role, phase, runId, alias, effort } = single;
  const outcome =
    (['failed', 'needs_decision'] as const).find((bad) =>
      deliveries.some((delivery) => delivery.outcome === bad),
    ) ?? 'done';
  const output =
    deliveries.length === 1 ? single : { task, profile, role, outcome, parallel: deliveries };
  const { resumed, tokens, durationMs } = single;
  const progress =
    gate &&
    advance(gate, {
      ...{ role, phase, runId, alias, effort, resumed, tokens, durationMs },
      terminalName: 'terminalName' in single ? single.terminalName : undefined,
      outcome: single.outcome,
      report: 'report' in single ? single.report : undefined,
    });
  const final = progress
    ? { ...output, workflow: progress, accepted: progress.status === 'approved' }
    : output;
  save(dir, 'state.json', final);
  const stuck = progress && ['paused', 'blocked'].includes(progress.status);
  return { final, exitCode: outcome === 'failed' ? 1 : stuck ? 2 : 0 };
}
