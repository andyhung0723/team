import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const HC_TIMEOUT_MS = 15_000;
/** 用這個標籤認出 Worker 的終端機。Team Monitor 和使用者自己的 Herdr 模組都會看，改名會讓它們認不得。 */
const OWNER_LABEL = 'owner=team';

export interface TerminalLaunch {
  /** 終端機名稱，在執行中的終端機裡不能重複。 */
  name: string;
  cwd: string;
  argv: string[];
  labels?: Record<string, string>;
}

export type TerminalStatus =
  /** turns 是已經結束的回合數，查不到時不給。 */
  | { state: 'live'; blocked?: boolean; working?: boolean; turns?: number }
  | { state: 'finished'; exit_code: number | null; signal: string | null }
  | { state: 'missing' };

/** 執行端需要終端機做的事。正式環境是 hc，測試換成直接開子程序的版本。 */
export interface TerminalHost {
  launch(launch: TerminalLaunch): Promise<void>;
  status(name: string): Promise<TerminalStatus>;
  kill(name: string): Promise<void>;
  /** 移除已結束的終端機。已經不在也算成功。 */
  remove(name: string): Promise<void>;
}

interface HcError {
  kind: string;
  message: string;
}

export class HcTerminalHost implements TerminalHost {
  readonly #hcPath: string;
  readonly #parentArgs: string[];
  readonly #timeoutMs: number;

  /** inherit 由 hc 看環境變數決定父終端機，address 則直接指定。 */
  constructor(
    hcPath: string,
    parent: 'none' | 'inherit' | { address: string } = 'none',
    timeoutMs = HC_TIMEOUT_MS,
  ) {
    this.#hcPath = hcPath;
    this.#timeoutMs = timeoutMs;
    this.#parentArgs =
      parent === 'none'
        ? ['--no-parent']
        : [
            ...(parent === 'inherit' ? [] : ['--parent', parent.address]),
            '--outlive-parent',
            '--no-notify',
          ];
  }

  async launch({ name, cwd, argv, labels = {} }: TerminalLaunch): Promise<void> {
    await this.#hc([
      'run',
      '--bg',
      ...this.#parentArgs,
      '--json',
      '--name',
      name,
      '--label',
      OWNER_LABEL,
      ...Object.entries(labels).flatMap(([key, value]) => ['--label', key + '=' + value]),
      '--cwd',
      cwd,
      '--',
      ...argv,
    ]);
  }

  async status(name: string): Promise<TerminalStatus> {
    try {
      const terminal = JSON.parse(await this.#hc(['get', '--json', name])) as {
        state?: unknown;
        status?: { state?: string };
        turn?: unknown;
        exit_code?: unknown;
        signal?: unknown;
      };
      if (terminal.state !== 'finished')
        return {
          state: 'live',
          blocked: terminal.status?.state === 'blocked',
          working: terminal.status?.state === 'working',
          turns: typeof terminal.turn === 'number' ? terminal.turn : undefined,
        };

      return {
        state: 'finished',
        exit_code: typeof terminal.exit_code === 'number' ? terminal.exit_code : null,
        signal: terminal.signal == null ? null : String(terminal.signal),
      };
    } catch (error) {
      if (hcErrorOf(error)?.kind === 'not_found') return { state: 'missing' };
      throw error;
    }
  }

  async kill(name: string): Promise<void> {
    await this.#ignoringNotFound(['kill', '--json', name]);
  }

  async remove(name: string): Promise<void> {
    await this.#ignoringNotFound(['rm', '--json', name]);
  }

  async #ignoringNotFound(args: string[]): Promise<void> {
    try {
      await this.#hc(args);
    } catch (error) {
      if (hcErrorOf(error)?.kind !== 'not_found') throw error;
    }
  }

  async #hc(args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync(this.#hcPath, args, { timeout: this.#timeoutMs });
      return stdout;
    } catch (error) {
      const hcError = hcErrorOf(error);
      if (!hcError) throw error;
      throw Object.assign(new Error(`hc ${args[0]} 失敗：${hcError.message}`), { hcError });
    }
  }
}

/** hc 出錯時會在輸出裡印 {"error":{"kind","message"}}；已經轉換過的錯誤則直接帶著 hcError。 */
function hcErrorOf(error: unknown): HcError | null {
  if (typeof error !== 'object' || error === null) return null;
  if ('hcError' in error) return error.hcError as HcError;

  for (const stream of ['stdout', 'stderr'] as const) {
    const text = (error as Record<string, unknown>)[stream];
    if (typeof text !== 'string') continue;

    try {
      const parsed = JSON.parse(text) as { error?: Partial<HcError> };
      if (typeof parsed.error?.kind === 'string') {
        return { kind: parsed.error.kind, message: parsed.error.message ?? parsed.error.kind };
      }
    } catch {
      continue;
    }
  }
  return null;
}
