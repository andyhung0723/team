/**
 * 包裝程式：在 hc 終端機裡執行，用法是 node run-wrapper.ts <run 目錄>。
 *
 * 它啟動 spec.json 指定的 CLI，把 CLI 的輸出轉成正規化事件寫進 run 目錄，
 * 同時在終端機印出給人看的進度，CLI 結束後寫下 result.json。
 * 它只認 run 目錄，不連控制面，所以控制面重啟或當掉都不影響進行中的執行。
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

import type { AgentEvent, AgentEventBody } from './agent-event.ts';
import { describeEvent } from './event-description.ts';
import { providerFor } from './providers/provider.ts';
import { PRIVATE_FILE, RunDirectory } from './run-directory.ts';
import { TeamTerminal } from './team-terminal.ts';
import { judgeRun } from './verdict.ts';
import { environmentForRun } from './team-environment.ts';

const KILL_GRACE_MS = 5_000;
const EXIT_GRACE_MS = 2_000;
const STOP_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;

interface ChildExit {
  exit_code: number | null;
  signal: string | null;
}

const runDirectoryPath = process.argv[2];
if (!runDirectoryPath) {
  console.error('用法：node run-wrapper.ts <run 目錄>');
  process.exit(2);
}

// 終端機被關掉之後往畫面寫會失敗。紀錄都在檔案裡，畫面寫不出去不該讓收尾中斷
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

const runDirectory = new RunDirectory(runDirectoryPath);
const spec = runDirectory.readSpec();
const terminal = spec.team?.worker
  ? new TeamTerminal(spec, (text) => process.stdout.write(text))
  : undefined;
const provider = providerFor(spec.provider);
const parser = provider.createOutputParser();
runDirectory.writeReportSchema(spec.report_schema);
const command = provider.buildCommand(spec, { reportSchemaPath: runDirectory.reportSchemaPath });

let nextSeq = 0;
let timedOut = false;
let stoppedBySignal: string | null = null;
let launchError: string | null = null;

const startedAt = new Date().toISOString();
record({
  type: 'run_started',
  run_id: spec.run_id,
  provider: spec.provider,
  model: spec.model,
  effort: spec.effort,
  cwd: spec.cwd,
});

const child = spawn(spec.executable, command.args, {
  cwd: spec.cwd,
  env: environmentForRun(spec),
  stdio: ['pipe', 'pipe', 'pipe'],
});

// CLI 一啟動就失敗時，寫入標準輸入會得到 EPIPE；真正的原因由 exit 流程回報
child.stdin.on('error', () => {});
child.stdin.end(command.stdin);

const outputLines = createInterface({ input: child.stdout });
const outputDone = once(outputLines, 'close');
outputLines.on('line', (line) => {
  appendFileSync(runDirectory.outputPath, `${line}\n`, PRIVATE_FILE);
  parser.parseLine(line).forEach(record);
});

child.stderr.on('data', (chunk: Buffer) => {
  appendFileSync(runDirectory.stderrPath, chunk, PRIVATE_FILE);
  if (!terminal) process.stderr.write(chunk);
});

const timeout = setTimeout(() => {
  timedOut = true;
  stopChild();
}, spec.timeout_seconds * 1000);

for (const signal of STOP_SIGNALS) {
  process.on(signal, () => {
    stoppedBySignal ??= signal;
    stopChild();
  });
}

const exit = await childExit();
clearTimeout(timeout);
await outputDone;

const outcome = parser.outcome();
const result = {
  ...outcome,
  provider_error: launchError ?? outcome.provider_error,
  run_id: spec.run_id,
  exit_code: exit.exit_code,
  signal: stoppedBySignal ?? exit.signal,
  timed_out: timedOut,
  started_at: startedAt,
  finished_at: new Date().toISOString(),
};
runDirectory.writeResult(result);
terminal?.finish(
  judgeRun(
    result,
    { state: 'finished', exit_code: result.exit_code, signal: result.signal },
    spec.team?.worker?.role,
  ),
);
// result.json 先寫好才發出結束事件，看到事件的人一定讀得到結果
record({
  type: 'run_finished',
  exit_code: exit.exit_code,
  signal: stoppedBySignal ?? exit.signal,
  timed_out: timedOut,
});

// 讓還沒寫出去的輸出有機會送完；萬一有東西卡住事件迴圈，時間到就強制結束
process.exitCode = exit.exit_code ?? 1;
setTimeout(() => process.exit(), EXIT_GRACE_MS).unref();

function record(body: AgentEventBody): void {
  const event: AgentEvent = { seq: nextSeq++, at: new Date().toISOString(), ...body };
  appendFileSync(runDirectory.eventsPath, `${JSON.stringify(event)}\n`, PRIVATE_FILE);

  if (terminal) return terminal.record(event);
  const description = describeEvent(event);
  if (description) console.log(description);
}

function stopChild(): void {
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
}

function childExit(): Promise<ChildExit> {
  return new Promise((resolve) => {
    child.once('error', (error) => {
      launchError = `無法啟動 ${spec.executable}：${error.message}`;
      console.error(launchError);
      outputLines.close();
      resolve({ exit_code: null, signal: null });
    });
    child.once('close', (exitCode, signal) => resolve({ exit_code: exitCode, signal }));
  });
}
