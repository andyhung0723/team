import { existsSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import type { AgentEvent } from './agent-event.ts';
import {
  interactiveCommand,
  readTurn,
  conclude,
  waitingForPermission,
  hasSubmitted,
  recordTurnsBefore,
  turnsBefore,
} from './interactive-claude.ts';
import { transcriptPoller } from './interactive-transcript.ts';
import { EventFollower } from './event-follower.ts';
import { untrustedFolders } from './folder-trust.ts';
import { providerFor } from './providers/provider.ts';
import { RunDirectory } from './run-directory.ts';
import type { RunResult } from './run-result.ts';
import {
  newRunId,
  runSpecSchema,
  type Access,
  type Effort,
  type ProviderName,
  type RunId,
  type RunSpec,
  type ToolServer,
  type TeamRun,
} from './run-spec.ts';
import { assertTeamAllowed, locations, resolveMode, type ModeOptions } from './team-mode.ts';
import type { TerminalHost, TerminalStatus } from './terminal-host.ts';
import { workerLabels } from './team-terminal.ts';
import { judgeRun, type Verdict } from './verdict.ts';

const WRAPPER_PATH = fileURLToPath(new URL('./run-wrapper.ts', import.meta.url));
/** 包裝程式自己會在時限到時收尾；超過時限這麼久終端機還在，才由這裡強制中止。 */
const KILL_BACKSTOP_MS = 30_000;
/** 交付後等 CLI 停下來的時間。過了還在忙，代表有人接著用。 */
const CLOSE_GRACE_MS = 10_000;

/** 從指示就算得出名稱，不用另外記。 */
export function terminalName(spec: RunSpec): string {
  const worker = spec.team?.worker;
  const prefix = worker
    ? worker.model + '-' + (worker.phase ?? worker.role)
    : spec.team?.terminalPrefix;
  if (!prefix) return spec.run_id;
  // hc 限制 32 字元。將 14 位日期時間轉為最多 9 位 base36，保留原本的隨機尾碼。
  const [, date, time, suffix] = spec.run_id.split('-');
  return prefix.slice(0, 18) + '-' + Number(`${date}${time}`).toString(36) + suffix;
}

/** 討論本來就要接著聊，使用者指定保留的也不關。 */
function closesAfterDelivery({ team }: RunSpec): boolean {
  return (
    team?.runtime === 'interactive' &&
    team.worker !== undefined &&
    team.worker.role !== 'discuss' &&
    !team.keepTerminal
  );
}

/** 首輪之後又有新回合就是有人續談。查不到回合數時當成有人在用。 */
function isUnattended(status: TerminalStatus, directory: RunDirectory): boolean {
  return (
    status.state === 'live' &&
    !status.working &&
    !status.blocked &&
    status.turns !== undefined &&
    status.turns <= turnsBefore(directory) + 1
  );
}

/** 停下來等使用者：核准動作，或還沒信任資料夾，第一輪送不出去。 */
export function waitsForUser(
  status: TerminalStatus,
  directory: RunDirectory,
  submitted: boolean,
  untrusted: () => string[],
): boolean {
  if (status.state !== 'live') return false;
  if (status.blocked || waitingForPermission(directory)) return true;
  return !submitted && untrusted().length > 0;
}

const ACCESS_LABELS: Record<Access, string> = { write: '可以改檔案', read_only: '唯讀' };

export interface AgentRunnerOptions {
  /** 每次執行在這底下開一個以 run id 命名的目錄。 */
  runsDir: string;
  terminals: TerminalHost;
  /** 各家 CLI 的絕對路徑。這台機器上沒裝的就不會在裡面。 */
  executables: Partial<Record<ProviderName, string>>;
  /** agent 執行時的 PATH。 */
  path: string;
  statusPollIntervalMs?: number;
  closeGraceMs?: number;
}

export interface RunRequest {
  /** 派工層需要先把 run id 記下來再啟動時自己給；不給就由這裡產生。 */
  runId?: RunId;
  provider: ProviderName;
  model: string;
  effort: Effort;
  /** agent 的工作目錄，必須是已存在的絕對路徑。 */
  cwd: string;
  /** 不給就是可以改檔案。 */
  access?: Access;
  prompt: string;
  reportSchema: Record<string, unknown>;
  /** 不需要核准就能執行的指令開頭。不給就只能做 CLI 本身認為安全的事。 */
  allowedCommands?: string[];
  /** 另外給 agent 的工具。只有能改檔案的執行方式接了。 */
  toolServer?: ToolServer;
  /** 讓 agent 能產生圖片。不給就是不行。 */
  canDraw?: boolean;
  timeoutSeconds: number;
  maxBudgetUsd?: number;
  team?: TeamRun;
  modeOptions?: ModeOptions;
}

export interface RunCompletion {
  runId: RunId;
  verdict: Verdict;
  /** 包裝程式沒能收尾時是 null。 */
  result: RunResult | null;
  /** 交付後終端機已經關閉。只有互動模式會給。 */
  terminalClosed?: boolean;
}

export interface StartedRun {
  runId: RunId;
  /** 終端機名稱，可以用 hc attach <名稱> 進去看。 */
  terminalName: string;
  directory: string;
  completion: Promise<RunCompletion>;
}

/**
 * 啟動一次 agent 執行並看著它跑完。
 * 一次執行就是一個終端機加一個 run 目錄；這裡不排隊、不重試，那是派工層的事。
 */
export class AgentRunner {
  readonly #options: AgentRunnerOptions;

  constructor(options: AgentRunnerOptions) {
    this.#options = options;
  }

  async start(request: RunRequest, onEvent: (event: AgentEvent) => void): Promise<StartedRun> {
    if (request.team && process.env.TEAM_WORKER === '1') {
      throw new Error('team Worker 不能再次派工，請將需要的工作回報 Commander');
    }
    if (request.team) {
      const projectDir = request.modeOptions?.projectDir ?? request.cwd;
      if (!isAbsolute(projectDir)) throw new Error(`專案目錄必須是絕對路徑：${projectDir}`);
      const paths = locations(request.team.profile, projectDir, request.modeOptions?.session);
      assertTeamAllowed(resolveMode(paths, request.modeOptions));
    }
    assertWorkingDirectory(request.cwd);
    const executable = this.#executableFor(request.provider, request.access ?? 'write');

    const spec: RunSpec = runSpecSchema.parse({
      run_id: request.runId ?? newRunId(),
      provider: request.provider,
      executable,
      model: request.model,
      effort: request.effort,
      cwd: request.cwd,
      access: request.access,
      prompt: request.prompt,
      report_schema: request.reportSchema,
      allowed_commands: request.allowedCommands ?? [],
      tool_server: request.toolServer ?? null,
      can_draw: request.canDraw,
      timeout_seconds: request.timeoutSeconds,
      max_budget_usd: request.maxBudgetUsd ?? null,
      path: this.#options.path,
      team: request.team,
    });
    const directory = new RunDirectory(join(this.#options.runsDir, spec.run_id));
    directory.writeSpec(spec);

    const follower = new EventFollower(directory.eventsPath, onEvent);
    await this.#options.terminals.launch({
      name: terminalName(spec),
      labels: workerLabels(spec),
      cwd: spec.cwd,
      argv:
        spec.team?.runtime === 'interactive'
          ? interactiveCommand(spec, directory)
          : [process.execPath, WRAPPER_PATH, directory.path],
    });
    follower.start();

    return {
      runId: spec.run_id,
      terminalName: terminalName(spec),
      directory: directory.path,
      completion: this.#watch(spec, directory, follower),
    };
  }

  /**
   * 重新接上一次已經啟動過的執行，用在控制面重啟之後。
   * 事件會從頭重播一次，接收端要能忽略已經收過的序號。找不到這次執行的紀錄時回傳 null。
   * restartClock 讓互動模式的時限從現在重新算。斷掉的期間可能都在等使用者核准，沒有人記得扣掉多久。
   */
  attach(
    runId: RunId,
    onEvent: (event: AgentEvent) => void,
    { restartClock = false } = {},
  ): StartedRun | null {
    const directory = new RunDirectory(join(this.#options.runsDir, runId));
    const spec = directory.findSpec();
    if (!spec) return null;

    const follower = new EventFollower(directory.eventsPath, onEvent);
    follower.start();

    return {
      runId,
      terminalName: terminalName(spec),
      directory: directory.path,
      completion: this.#watch(spec, directory, follower, restartClock),
    };
  }

  /** 中止執行中的終端機。已經結束或不存在都不算錯。 */
  async stop(runId: RunId): Promise<void> {
    const spec = new RunDirectory(join(this.#options.runsDir, runId)).findSpec();
    await this.#options.terminals.kill(spec ? terminalName(spec) : runId);
  }

  /**
   * 關閉先前為了讓使用者查看而留下的終端機，派下一個階段前呼叫。
   * 還沒交付、有人接手或正在忙的都不碰。
   */
  async closeDelivered(): Promise<void> {
    await Promise.all(
      this.#deliveredRuns().map(async ({ spec, directory }) => {
        const name = terminalName(spec);
        if (isUnattended(await this.#statusOrLive(name), directory)) await this.#close(name);
      }),
    );
  }

  #deliveredRuns(): { spec: RunSpec; directory: RunDirectory }[] {
    const { runsDir } = this.#options;
    if (!existsSync(runsDir)) return [];
    return readdirSync(runsDir).flatMap((runId) => {
      const directory = new RunDirectory(join(runsDir, runId));
      try {
        const spec = directory.findSpec();
        const result = directory.readResult();
        return spec && result && !result.taken_over && closesAfterDelivery(spec)
          ? [{ spec, directory }]
          : [];
      } catch {
        return []; // 舊版或損壞的紀錄不該擋住新的派工。
      }
    });
  }

  #executableFor(provider: ProviderName, access: Access): string {
    if (!providerFor(provider).supports.includes(access)) {
      throw new Error(`${provider} 沒有接「${ACCESS_LABELS[access]}」這種執行方式`);
    }

    const executable = this.#options.executables[provider];
    if (!executable) throw new Error(`這台機器的 PATH 裡找不到 ${provider}`);
    return executable;
  }

  async #watch(
    spec: RunSpec,
    directory: RunDirectory,
    follower: EventFollower,
    restartClock = false,
  ): Promise<RunCompletion> {
    if (spec.team?.runtime === 'interactive') {
      try {
        const started = restartClock ? Date.now() : Date.parse(readTurn(directory).startedAt);
        const poll = spec.provider === 'claude' ? undefined : transcriptPoller(spec, directory);
        const untrusted = await untrustedFolders(spec, directory);
        let last = Date.now(),
          paused = 0;
        const deadline = started + spec.timeout_seconds * 1000;
        const name = terminalName(spec);
        while (!directory.readResult()) {
          const status = await this.#statusOrLive(name);
          if (status.state === 'live' && status.working && status.turns !== undefined)
            recordTurnsBefore(directory, status.turns);
          try {
            poll?.();
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              conclude(directory, { error: '無法讀取互動紀錄，請檢查原終端機和紀錄格式' });
              break;
            }
          }
          if (directory.readResult()) break;
          const now = Date.now();
          const submitted = hasSubmitted(directory);
          if (waitsForUser(status, directory, submitted, untrusted)) paused += now - last;
          last = now;
          const startupExpired = now - started - paused >= 90_000 && !submitted;
          if (status.state !== 'live') {
            conclude(directory, { error: '互動終端機在回報前已結束' });
          } else if (startupExpired || now - paused >= deadline) {
            const error = startupExpired
              ? '90 秒內未收到首輪紀錄，請確認登入、專案信任、Hook 或 Session 紀錄'
              : '互動任務逾時';
            if (conclude(directory, { error, timedOut: true }))
              await this.#options.terminals.kill(name);
          } else await delay(this.#options.statusPollIntervalMs ?? 500);
        }
        const result = directory.readResult();
        const verdict = judgeRun(result, { state: 'live' }, spec.team.worker?.role);
        const terminalClosed =
          verdict.outcome === 'done' && closesAfterDelivery(spec)
            ? await this.#closeWhenIdle(name, directory)
            : false;
        return { runId: spec.run_id, verdict, result, terminalClosed };
      } finally {
        await follower.finish();
      }
    }
    const terminal = await this.#waitUntilNotLive(spec);
    await follower.finish();

    const result = directory.readResult();
    const verdict = judgeRun(result, terminal, spec.team?.worker?.role);
    if (!spec.team?.worker || verdict.outcome !== 'failed') {
      await this.#options.terminals.remove(terminalName(spec));
    }
    return { runId: spec.run_id, verdict, result };
  }

  /** 交付當下 CLI 可能還在存對話紀錄，連續兩次都閒著才關。 */
  async #closeWhenIdle(name: string, directory: RunDirectory): Promise<boolean> {
    const { statusPollIntervalMs = 500, closeGraceMs = CLOSE_GRACE_MS } = this.#options;
    const giveUpAt = Date.now() + closeGraceMs;
    let wasIdle = false;

    while (Date.now() < giveUpAt) {
      const status = await this.#statusOrLive(name);
      const idle = isUnattended(status, directory);
      if (status.state !== 'live' || (idle && wasIdle)) return this.#close(name);
      wasIdle = idle;
      await delay(statusPollIntervalMs);
    }
    return false;
  }

  /** 關不掉不影響已經交付的結果，留給呼叫端回報。 */
  async #close(name: string): Promise<boolean> {
    const { terminals } = this.#options;
    try {
      await terminals.kill(name);
      await terminals.remove(name);
      return true;
    } catch {
      return false;
    }
  }

  async #waitUntilNotLive(spec: RunSpec): Promise<TerminalStatus> {
    const { terminals, statusPollIntervalMs = 1_000 } = this.#options;
    const killAt = Date.now() + spec.timeout_seconds * 1000 + KILL_BACKSTOP_MS;
    const name = terminalName(spec);
    let killed = false;

    for (;;) {
      const status = await this.#statusOrLive(name);
      if (status.state !== 'live') return status;

      if (!killed && Date.now() >= killAt) {
        killed = true;
        await terminals.kill(name);
      }
      await delay(statusPollIntervalMs);
    }
  }

  /** 查詢一時失敗（例如 hc 剛好重啟）不代表執行結束，當成還在跑，下一輪再問。 */
  async #statusOrLive(name: string): Promise<TerminalStatus> {
    try {
      return await this.#options.terminals.status(name);
    } catch {
      return { state: 'live' };
    }
  }
}

function assertWorkingDirectory(cwd: string): void {
  if (!isAbsolute(cwd)) throw new Error(`工作目錄必須是絕對路徑，目前是「${cwd}」`);

  const stats = statSync(cwd, { throwIfNoEntry: false });
  if (!stats?.isDirectory()) throw new Error(`工作目錄不存在：${cwd}`);
}
