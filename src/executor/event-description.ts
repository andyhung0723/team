import type { AgentEvent, AgentEventBody, ToolKind } from './agent-event.ts';

const TOOL_KIND_LABELS: Record<ToolKind, string> = {
  read: '讀取',
  edit: '修改',
  draw: '畫圖',
  command: '執行',
  search: '搜尋',
  web: '上網',
  delegate: '交辦',
  report: '回報',
  other: '工具',
};

const MESSAGE_PREVIEW_LENGTH = 300;

/** 把事件寫成給人看的一行。終端機畫面與指令列工具共用，回傳 null 代表這筆不值得顯示。 */
export function describeEvent(event: AgentEvent | AgentEventBody): string | null {
  switch (event.type) {
    case 'run_started':
      return `▶ ${event.provider} ${event.model}（effort ${event.effort}）於 ${event.cwd}`;
    case 'session_started':
      return `  session ${event.session_id}`;
    case 'thinking':
      return '  思考中';
    case 'message':
      return `  說：${preview(event.text)}`;
    case 'tool_started':
      return `  ${TOOL_KIND_LABELS[event.kind]} ${event.tool} ${event.summary}`.trimEnd();
    case 'tool_finished':
      return event.ok ? null : '  ✗ 上一個動作失敗或被拒絕';
    case 'quota':
      return `  額度 ${event.windows.map(describeQuotaWindow).join('、')}`;
    case 'run_finished':
      return `■ 結束（${describeExit(event)}）`;
  }
}

function describeQuotaWindow(window: { window: string; utilization: number }): string {
  return `${window.window} ${Math.round(window.utilization * 100)}%`;
}

function describeExit(event: {
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
}): string {
  if (event.timed_out) return '逾時，已中止';
  if (event.signal) return `被訊號 ${event.signal} 中止`;
  return `exit code ${event.exit_code ?? '未知'}`;
}

function preview(text: string): string {
  const singleLine = text.replaceAll(/\s+/g, ' ');
  return singleLine.length > MESSAGE_PREVIEW_LENGTH
    ? `${singleLine.slice(0, MESSAGE_PREVIEW_LENGTH - 1)}…`
    : singleLine;
}
