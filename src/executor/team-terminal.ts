import type { AgentEventBody } from './agent-event.ts';
import type { RunSpec } from './run-spec.ts';
import type { Verdict } from './verdict.ts';

const apps = { claude: 'claude-code', codex: 'codex', agy: 'agy' };

export function workerLabels(spec: RunSpec) {
  const worker = spec.team?.worker;
  if (worker)
    return { provider: spec.provider, model: worker.model, role: worker.phase ?? worker.role };
}

export class TeamTerminal {
  readonly #active = new Map<string, string>();
  readonly #start = Date.now();
  readonly #app: string;
  readonly #write: (text: string) => void;
  #completed = 0;
  #failed = 0;
  #last = '';

  constructor(spec: RunSpec, write: (text: string) => void) {
    this.#write = write;
    this.#app = apps[spec.provider];
    const labels = workerLabels(spec);
    this.#line(
      [
        labels?.model ?? spec.provider,
        labels?.role,
        spec.effort,
        spec.access,
        spec.team?.worker?.task,
        spec.run_id,
      ]
        .filter(Boolean)
        .join(' · '),
    );
    this.#status('working', '啟動中');
  }

  record(event: AgentEventBody) {
    if (event.type === 'tool_started') {
      // 工具參數可能含有憑證或終端機控制碼，只呈現正規化類別與工具名稱。
      const name = event.tool.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 48) || event.kind;
      this.#active.set(event.tool_use_id, name);
      this.#line('› ' + name);
      this.#status('working', name);
    } else if (event.type === 'tool_finished') {
      const name = this.#active.get(event.tool_use_id);
      if (!name) return;
      this.#active.delete(event.tool_use_id);
      if (event.ok) this.#completed++;
      else this.#failed++;
      this.#line((event.ok ? '✓ ' : '✗ ') + name + ' · ' + this.#counts());
      this.#status('working', this.#active.values().next().value ?? '處理中');
    } else if (
      event.type === 'thinking' ||
      event.type === 'session_started' ||
      event.type === 'message'
    ) {
      const activity =
        event.type === 'thinking' ? '思考中' : event.type === 'message' ? '整理回報' : '執行中';
      if (!this.#active.size && this.#status('working', activity)) this.#line(activity);
    }
  }

  finish(verdict: Verdict) {
    const rejected =
      verdict.outcome === 'done' &&
      ['request_changes', 'fail'].includes(String(verdict.report.verdict));
    const state =
      verdict.outcome === 'failed'
        ? 'error'
        : verdict.outcome === 'needs_decision' || rejected
          ? 'blocked'
          : 'done';
    const label =
      verdict.outcome === 'failed'
        ? '失敗 · ' + verdict.reason
        : state === 'blocked'
          ? rejected
            ? '退回修正'
            : '需要決策'
          : '完成';
    this.#line(label + ' · ' + this.#counts());
    this.#status(state, label);
  }

  #counts() {
    return `成功 ${this.#completed} · 失敗 ${this.#failed} · 未結束 ${this.#active.size}`;
  }

  #line(text: string) {
    const seconds = Math.floor((Date.now() - this.#start) / 1000);
    const elapsed = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    this.#write(`[${elapsed}] ${text}\n`);
  }

  #status(state: 'working' | 'blocked' | 'error' | 'done', message: string) {
    const payload = `state=${state}:app=${this.#app}:msg=${Buffer.from(message).toString('base64')}`;
    if (payload === this.#last) return false;
    this.#last = payload;
    this.#write(`\x1b]7501;${payload}\x1b\\`);
    return true;
  }
}
