import { z } from 'zod';

import {
  finalCheckReportSchema,
  reviewReportSchema,
  testReportSchema,
  planReportSchema,
  runReportSchema,
  type RunReport,
} from './run-report.ts';
import type { RunResult } from './run-result.ts';
import type { TerminalStatus } from './terminal-host.ts';

export type FailureReason =
  /** 還沒開始跑就失敗：工作目錄準備不起來、終端機開不了。由派工層填，不是這裡判出來的。 */
  | 'launch_failed'
  /** 相依套件裝不起來，agent 沒有啟動。由派工層填。 */
  | 'install_failed'
  /** 超過時限，被包裝程式中止。 */
  | 'timed_out'
  /** 被中止，或包裝程式沒能收尾（終端機被關、行程被殺）。 */
  | 'terminated'
  /** CLI 自己回報錯誤，或以非零代碼結束。 */
  | 'cli_error'
  /** 使用額度用完，agent 做到一半停下來。派工層會等額度重置再跑一次，任務不會因此失敗。 */
  | 'quota_exhausted'
  /** CLI 正常結束，但沒有交出符合格式的回報。 */
  | 'invalid_report'
  /** agent 做完了，但派工層沒能把它的改動 commit 起來。由派工層填。 */
  | 'commit_failed'
  /** agent 動了它這個角色不該動的檔案，這一趟寫的東西已經還原。由派工層填。 */
  | 'out_of_bounds';

export type Verdict =
  | { outcome: 'done'; report: RunReport }
  | { outcome: 'needs_decision'; report: RunReport }
  | { outcome: 'failed'; reason: FailureReason; detail: string };

/**
 * 一次執行算完成、需要人決定，還是失敗。
 * 只看機械事實：有沒有結果檔、怎麼結束的、回報合不合格式。回報內容寫得對不對不在這裡判斷。
 */
export function judgeRun(
  result: RunResult | null,
  terminal: TerminalStatus,
  role?: string,
): Verdict {
  if (!result) {
    return failed('terminated', `包裝程式沒有留下結果（終端機：${describeTerminal(terminal)}）`);
  }
  if (result.timed_out) return failed('timed_out', result.provider_error ?? '超過時限，已中止');
  if (result.signal) return failed('terminated', `被訊號 ${result.signal} 中止`);

  if (result.quota_exhausted) {
    return failed('quota_exhausted', result.provider_error ?? '使用額度用完了');
  }
  if (result.provider_error) return failed('cli_error', result.provider_error);
  if (result.exit_code !== 0) {
    return failed('cli_error', `CLI 以 exit code ${result.exit_code ?? '未知'} 結束`);
  }

  const report = runReportSchema.safeParse(result.report);
  if (!report.success) {
    return failed(
      'invalid_report',
      result.report === null ? 'CLI 沒有交出回報' : z.prettifyError(report.error),
    );
  }
  if (report.data.status === 'done' && role) {
    const schema = ['review', 'security', 'plan-review'].includes(role)
      ? reviewReportSchema
      : role === 'test'
        ? testReportSchema
        : role === 'e2e'
          ? finalCheckReportSchema
          : role === 'plan'
            ? planReportSchema
            : undefined;
    const checked = schema?.safeParse(report.data);
    if (checked && !checked.success)
      return failed('invalid_report', z.prettifyError(checked.error));
  }
  return { outcome: report.data.status, report: report.data };
}

function failed(reason: FailureReason, detail: string): Verdict {
  return { outcome: 'failed', reason, detail };
}

function describeTerminal(terminal: TerminalStatus): string {
  switch (terminal.state) {
    case 'missing':
      return '已不存在';
    case 'live':
      return '仍在執行';
    case 'finished':
      return terminal.signal
        ? `被訊號 ${terminal.signal} 結束`
        : `exit code ${terminal.exit_code ?? '未知'}`;
  }
}
