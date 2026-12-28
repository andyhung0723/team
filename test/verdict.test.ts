import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RunResult } from '../src/executor/run-result.ts';
import type { TerminalStatus } from '../src/executor/terminal-host.ts';
import { judgeRun } from '../src/executor/verdict.ts';

const exitedCleanly: TerminalStatus = { state: 'finished', exit_code: 0, signal: null };

function result(overrides: Partial<RunResult> = {}): RunResult {
  return {
    run_id: 'run-20261215-140000-abcd',
    exit_code: 0,
    signal: null,
    timed_out: false,
    session_id: 'session-1',
    report: { status: 'done', summary: '做完了', files_changed: ['a.txt'] },
    provider_error: null,
    quota_exhausted: null,
    permission_denials: [],
    usage: null,
    started_at: '2026-12-15T06:00:00.000Z',
    finished_at: '2026-12-15T06:00:05.000Z',
    ...overrides,
  };
}

test('正常結束且回報 done → 完成，回報的其他欄位原樣保留', () => {
  const verdict = judgeRun(result(), exitedCleanly);

  assert.equal(verdict.outcome, 'done');
  assert.deepEqual(verdict.outcome === 'done' && verdict.report.files_changed, ['a.txt']);
});

test('正常結束且回報 needs_decision → 需要人決定', () => {
  const report = { status: 'needs_decision', summary: '權限被拒' };

  assert.equal(judgeRun(result({ report }), exitedCleanly).outcome, 'needs_decision');
});

const failures: Array<{
  name: string;
  result: RunResult | null;
  terminal?: TerminalStatus;
  reason: string;
  detail: RegExp;
}> = [
  {
    name: '沒有結果檔，終端機被訊號結束',
    result: null,
    terminal: { state: 'finished', exit_code: null, signal: '9' },
    reason: 'terminated',
    detail: /沒有留下結果.*訊號 9/,
  },
  {
    name: '沒有結果檔，終端機已不存在',
    result: null,
    terminal: { state: 'missing' },
    reason: 'terminated',
    detail: /已不存在/,
  },
  {
    name: '逾時（即使同時帶著訊號）',
    result: result({ timed_out: true, exit_code: null, signal: 'SIGTERM', report: null }),
    reason: 'timed_out',
    detail: /超過時限/,
  },
  {
    name: '被訊號中止',
    result: result({ exit_code: null, signal: 'SIGHUP', report: null }),
    reason: 'terminated',
    detail: /SIGHUP/,
  },
  {
    name: 'CLI 回報錯誤',
    result: result({ exit_code: 1, provider_error: 'budget_exhausted：用完了', report: null }),
    reason: 'cli_error',
    detail: /budget_exhausted/,
  },
  {
    name: 'CLI 回報錯誤但 exit code 是 0',
    result: result({ provider_error: 'api_error：壞了' }),
    reason: 'cli_error',
    detail: /api_error/,
  },
  {
    name: '使用額度用完',
    result: result({
      exit_code: 1,
      provider_error: "api_error：You've hit your 5-hour limit",
      quota_exhausted: { resets_at: null },
      report: null,
    }),
    reason: 'quota_exhausted',
    detail: /5-hour limit/,
  },
  {
    name: '非零 exit code 且沒有錯誤訊息',
    result: result({ exit_code: 2, report: null }),
    reason: 'cli_error',
    detail: /exit code 2/,
  },
  {
    name: '沒有回報',
    result: result({ report: null }),
    reason: 'invalid_report',
    detail: /沒有交出回報/,
  },
  {
    name: '回報的 status 不在允許的值裡',
    result: result({ report: { status: 'finished', summary: 'x' } }),
    reason: 'invalid_report',
    detail: /status/,
  },
  {
    name: '回報缺 summary',
    result: result({ report: { status: 'done' } }),
    reason: 'invalid_report',
    detail: /summary/,
  },
];

for (const { name, result: runResult, terminal = exitedCleanly, reason, detail } of failures) {
  test(`${name} → 失敗（${reason}）`, () => {
    const verdict = judgeRun(runResult, terminal);

    assert.equal(verdict.outcome, 'failed');
    assert.equal(verdict.outcome === 'failed' && verdict.reason, reason);
    assert.match(verdict.outcome === 'failed' ? verdict.detail : '', detail);
  });
}

const finalCheck = {
  status: 'done',
  summary: '驗完了',
  checks: [{ item: '1. 匯出', result: 'fail', evidence: '按鈕沒反應' }],
};

test('最後驗證逐條回報 → 完成，有沒過的也算做完，由流程決定退不退回', () => {
  const verdict = judgeRun(result({ report: finalCheck }), exitedCleanly, 'e2e');

  assert.equal(verdict.outcome, 'done');
});

test('最後驗證沒有逐條結果，或結果不是三種之一 → 失敗（invalid_report）', () => {
  const [check] = finalCheck.checks;
  for (const checks of [undefined, [{ ...check, result: 'skipped' }]]) {
    const verdict = judgeRun(result({ report: { ...finalCheck, checks } }), exitedCleanly, 'e2e');

    assert.equal(verdict.outcome === 'failed' && verdict.reason, 'invalid_report');
  }
});
