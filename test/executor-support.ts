import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';

import type { AgentEvent } from '../src/executor/agent-event.ts';
import { AgentRunner, type RunCompletion, type RunRequest } from '../src/executor/agent-runner.ts';
import { acceptanceReportJsonSchema } from '../src/executor/run-report.ts';
import type {
  TerminalHost,
  TerminalLaunch,
  TerminalStatus,
} from '../src/executor/terminal-host.ts';

for (const name of [
  'TEAM_MODE',
  'TEAM_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
]) {
  delete process.env[name];
}

export const FAKE_CLI_PATH = fixturePath('fake-cli.mjs');

export function fixturePath(name: string): string {
  return fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
}

export function fixtureLines(name: string): string[] {
  return readFileSync(fixturePath(name), 'utf8').split('\n').filter(Boolean);
}

/**
 * 照 agy 實測到的方式比對指令樣式：樣式用空白分段，第 n 段要完整符合指令的第 n 個詞；
 * 樣式比指令短時，符合開頭就算符合。
 */
export function matchesCommandPattern(pattern: string, command: string): boolean {
  const words = command.split(/\s+/).filter(Boolean);

  return pattern.split(' ').every((wordPattern, index) => {
    const word = words[index];
    return word !== undefined && new RegExp(`^(?:${wordPattern})$`).test(word);
  });
}

export interface FakeCliScenario {
  /**
   * 要照著印出來的樣本檔（test/fixtures 底下的檔名）。
   * claude-<版本>-*、agy-<版本>-*、codex-<版本>-* 是真的 CLI 錄下來的；
   * review-*、security-review-*、plan-*、design-*（Claude 的格式）與
   * test-*、illustration-*（Codex 的格式）是照同樣格式手寫的。
   */
  output?: string;
  exit_code?: number;
  stderr?: string;
  hang?: boolean;
  line_delay_ms?: number;
  /** 執行時在工作目錄寫下這些檔案（路徑 → 內容），模擬 agent 改了東西。圖檔用 base64 給。 */
  writes?: Record<string, string | { base64: string }>;
  /**
   * 被叫來審查（唯讀）時改演這一段；沒給就什麼都不輸出。
   * 給陣列就是每一輪審查各演一段，輪數比段數多時沿用最後一段。
   */
  review?: FakeCliAct | FakeCliAct[];
  /** 審查退回之後，實作 agent 第 2 輪起每次被叫回來修正時演的；沒給就什麼都不輸出。 */
  fixes?: FakeCliAct[];
  /** 被叫來規劃時演這一段；給陣列就是每一版各演一段。 */
  plan?: FakeCliAct | FakeCliAct[];
  /** 被叫來審核計畫時演這一段；給陣列就是每一輪各演一段。 */
  plan_review?: FakeCliAct | FakeCliAct[];
  /** 被叫來出設計稿時演這一段。 */
  design?: FakeCliAct | FakeCliAct[];
  /** 被叫來畫設計稿裡的圖時演這一段。 */
  illustrate?: FakeCliAct | FakeCliAct[];
  /** 被叫來審查資安時演這一段；給陣列就是每一輪各演一段。 */
  security_review?: FakeCliAct | FakeCliAct[];
  /** 被叫來補測試時演這一段；給陣列就是每一輪各演一段。 */
  test?: FakeCliAct | FakeCliAct[];
  /** 被叫來寫 E2E 測試時演這一段；給陣列就是每一輪各演一段。 */
  e2e_test?: FakeCliAct | FakeCliAct[];
}

/** 劇本裡的一段：某個角色某一輪的演出。 */
export type FakeCliAct = Omit<
  FakeCliScenario,
  | 'review'
  | 'security_review'
  | 'fixes'
  | 'plan'
  | 'plan_review'
  | 'design'
  | 'illustrate'
  | 'test'
  | 'e2e_test'
>;

/** 假 CLI 讀的劇本檔內容。 */
export function toScript({
  output,
  review,
  security_review: securityReview,
  fixes,
  plan,
  plan_review: planReview,
  design,
  illustrate,
  test,
  e2e_test: e2eTest,
  ...rest
}: FakeCliScenario): Record<string, unknown> {
  const acts = (given: FakeCliAct | FakeCliAct[]) => [given].flat().map((act) => toScript(act));

  return {
    ...rest,
    output_file: output ? fixturePath(output) : null,
    ...(review ? { review: acts(review) } : {}),
    ...(securityReview ? { security_review: acts(securityReview) } : {}),
    ...(fixes ? { fixes: acts(fixes) } : {}),
    ...(plan ? { plan: acts(plan) } : {}),
    ...(planReview ? { plan_review: acts(planReview) } : {}),
    ...(design ? { design: acts(design) } : {}),
    ...(illustrate ? { illustrate: acts(illustrate) } : {}),
    ...(test ? { test: acts(test) } : {}),
    ...(e2eTest ? { e2e_test: acts(e2eTest) } : {}),
  };
}

export interface FakeCliReceived {
  args: string[];
  stdin: string;
}

/** 不經過 hc，直接把終端機要跑的指令開成子程序。只給測試用。 */
export class DirectTerminalHost implements TerminalHost {
  readonly #terminals = new Map<string, { child: ChildProcess; status: TerminalStatus }>();

  launchCount = 0;

  async launch({ name, cwd, argv }: TerminalLaunch): Promise<void> {
    this.launchCount += 1;
    const [file = '', ...args] = argv;
    const terminal: { child: ChildProcess; status: TerminalStatus } = {
      child: spawn(file, args, { cwd, stdio: 'ignore' }),
      status: { state: 'live' },
    };
    terminal.child.once('close', (exitCode, signal) => {
      terminal.status = { state: 'finished', exit_code: exitCode, signal };
    });
    this.#terminals.set(name, terminal);
  }

  async status(name: string): Promise<TerminalStatus> {
    return this.#terminals.get(name)?.status ?? { state: 'missing' };
  }

  /** 和 hc kill 一樣先送 hangup，包裝程式有機會收尾。 */
  async kill(name: string): Promise<void> {
    this.#terminals.get(name)?.child.kill('SIGHUP');
  }

  /** 模擬包裝程式被強制結束，來不及寫結果。 */
  killWithoutCleanup(name: string): void {
    this.#terminals.get(name)?.child.kill('SIGKILL');
  }

  async remove(name: string): Promise<void> {
    this.#terminals.delete(name);
  }

  has(name: string): boolean {
    return this.#terminals.has(name);
  }
}

export interface ExecutorSandbox {
  workDir: string;
  runsDir: string;
  receivedByCli(): FakeCliReceived;
}

/** 一組用完就刪的工作目錄與 run 目錄，並在工作目錄放好假 CLI 的劇本。 */
export function createSandbox(context: TestContext, scenario: FakeCliScenario): ExecutorSandbox {
  const root = mkdtempSync(join(tmpdir(), 'executor-test-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));

  const workDir = mkdtempSync(join(root, 'work-'));
  writeFileSync(join(workDir, 'fake-cli-scenario.json'), JSON.stringify(toScript(scenario)));

  return {
    workDir,
    runsDir: join(root, 'runs'),
    receivedByCli: () =>
      JSON.parse(readFileSync(join(workDir, 'fake-cli-received.json'), 'utf8')) as FakeCliReceived,
  };
}

export function createRunner(
  sandbox: ExecutorSandbox,
  terminals: TerminalHost,
  executable: string = FAKE_CLI_PATH,
  closeGraceMs?: number,
): AgentRunner {
  return new AgentRunner({
    runsDir: sandbox.runsDir,
    terminals,
    executables: { claude: executable, agy: executable, codex: executable },
    path: process.env.PATH ?? '',
    statusPollIntervalMs: 50,
    closeGraceMs,
  });
}

export function runRequest(
  sandbox: ExecutorSandbox,
  overrides: Partial<RunRequest> = {},
): RunRequest {
  return {
    provider: 'claude',
    model: 'claude-haiku-5-5',
    effort: 'low',
    cwd: sandbox.workDir,
    prompt: '建立 hello.txt',
    reportSchema: acceptanceReportJsonSchema,
    timeoutSeconds: 30,
    ...overrides,
  };
}

export interface FinishedRun {
  completion: RunCompletion;
  events: AgentEvent[];
  terminalName: string;
}

export async function runToCompletion(
  runner: AgentRunner,
  request: RunRequest,
): Promise<FinishedRun> {
  const events: AgentEvent[] = [];
  const run = await runner.start(request, (event) => events.push(event));
  return { completion: await run.completion, events, terminalName: run.terminalName };
}
