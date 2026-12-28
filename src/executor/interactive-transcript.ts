import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { accountOf } from './accounts.ts';
import { conclude, parseReport, readTurn } from './interactive-claude.ts';
import { objectList, objectOrEmpty, parseObject, type JsonObject } from './providers/parsing.ts';
import type { RunDirectory } from './run-directory.ts';
import type { RunSpec } from './run-spec.ts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function entries(path: string) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}
function days(since: number) {
  const dates = new Set<string>();
  for (const offset of [-1, 0, 1]) {
    const d = new Date(since + offset * 86400000);
    dates.add(d.toISOString().slice(0, 10).replaceAll('-', '/'));
  }
  return dates;
}
function* candidates(spec: RunSpec, home: string, since: number) {
  if (spec.provider === 'codex') {
    if (!spec.team) return;
    const root = join(accountOf(spec.team.profile, home).codex, 'sessions');
    for (const day of days(since)) {
      const folder = join(root, day);
      for (const file of entries(folder)) {
        if (!file.startsWith('rollout-') || !file.endsWith('.jsonl')) continue;
        const session = basename(file, '.jsonl').slice(-36);
        if (uuid.test(session)) yield { session, file: join(folder, file) };
      }
    }
  } else {
    // 同目錄的 transcript.jsonl 會截斷長欄位，讀不到完整回報。
    const root = join(home, '.gemini/antigravity-cli/brain');
    for (const session of spec.team?.resume ? [spec.team.resume] : entries(root)) {
      if (uuid.test(session))
        yield {
          session,
          file: join(root, session, '.system_generated/logs/transcript_full.jsonl'),
        };
    }
  }
}

function matches(row: JsonObject, codex: boolean, marker: string) {
  if (!codex)
    return (
      row.type === 'USER_INPUT' &&
      typeof row.content === 'string' &&
      row.content.replace(/^<USER_REQUEST>\s*/, '').startsWith(marker + '\n')
    );
  const p = objectOrEmpty(row.payload);
  return (
    row.type === 'response_item' &&
    p.role === 'user' &&
    objectList(p.content).some(
      (c) =>
        c.type === 'input_text' && typeof c.text === 'string' && c.text.startsWith(marker + '\n'),
    )
  );
}

function count(n: unknown) {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

// CLI 自行分配 Session ID。只接受使用者訊息中的本次隨機識別碼，不能以最新檔案或 cwd 猜測。
export function transcriptPoller(spec: RunSpec, dir: RunDirectory, home = homedir()) {
  const turn = readTurn(dir);
  const marker = 'Team ' + spec.team!.worker!.role + ' ' + turn.token;
  const codex = spec.provider === 'codex';
  const since = Date.parse(turn.startedAt);
  const offsets = new Map<string, number>();
  let bound: { file: string; session: string } | undefined;
  let turnId: unknown;
  let input = 0,
    output = 0;
  const seen = new Set<unknown>();
  function finish(raw: string) {
    const usage =
      input || output
        ? {
            input_tokens: input,
            output_tokens: output,
            cost_usd: null,
            turns: seen.size,
            duration_ms: Date.now() - since,
          }
        : null;
    conclude(dir, { sessionId: bound!.session, usage, report: parseReport(spec, raw) });
  }
  function takenOver(error: string) {
    conclude(dir, { sessionId: bound!.session, error, takenOver: true });
  }
  function consume(row: JsonObject) {
    const p = objectOrEmpty(row.payload);
    if (codex) {
      if (row.type === 'event_msg' && p.type === 'task_started') {
        takenOver('Codex 已進入下一輪，原回報不完整');
        return true;
      }
      if (
        row.type === 'token_usage_record' &&
        (!turnId || p.turn_id === turnId) &&
        !seen.has(p.response_id)
      ) {
        seen.add(p.response_id);
        const u = objectOrEmpty(p.usage);
        input += count(u.input_tokens);
        output += count(u.output_tokens);
      }
      if (row.type !== 'event_msg' || (turnId && p.turn_id !== turnId)) return false;
      if (p.type === 'task_aborted') {
        takenOver('Codex 回合已中止');
        return true;
      }
      if (p.type === 'task_complete') {
        finish(String(p.last_agent_message ?? ''));
        return true;
      }
    } else {
      if (row.type === 'USER_INPUT') {
        takenOver('AGY 已由使用者接手');
        return true;
      }
      if (row.type !== 'PLANNER_RESPONSE' || row.status !== 'DONE' || seen.has(row.step_index))
        return false;
      seen.add(row.step_index);
      input += count(row.input_tokens) + count(row.cache_read_tokens);
      output += count(row.output_tokens) + count(row.thinking_tokens);
      const calls = objectList(row.tool_calls);
      const final = calls.find((c) => c.name === 'finish');
      if (final) {
        finish(JSON.stringify(final.args));
        return true;
      }
      if (!calls.length && typeof row.content === 'string' && row.content.trim()) {
        finish(row.content);
        return true;
      }
    }
    return false;
  }
  const starts = new Map<string, unknown>();
  return () => {
    if (dir.readResult()) return;
    for (const candidate of bound ? [bound] : candidates(spec, home, since)) {
      const { file, session } = candidate;
      const stat = statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.mtimeMs < since - 2000) continue;
      const offset = offsets.get(file) ?? 0;
      if (stat.size <= offset) continue;
      const fd = openSync(file, 'r');
      try {
        const bytes = Buffer.alloc(Math.min(16 * 1024 * 1024, stat.size - offset));
        const n = readSync(fd, bytes, 0, bytes.length, offset);
        let start = 0;
        while (start < n) {
          const end = bytes.indexOf(10, start);
          if (end < 0 || end >= n) break;
          const row = parseObject(bytes.toString('utf8', start, end));
          start = end + 1;
          if (!row) continue;
          if (!bound) {
            const p = objectOrEmpty(row.payload);
            if (row.type === 'event_msg' && p.type === 'task_started') starts.set(file, p.turn_id);
            if (!matches(row, codex, marker)) continue;
            bound = candidate;
            turnId = starts.get(file);
            const submitted = join(dir.path, 'submitted');
            if (!existsSync(submitted)) {
              writeFileSync(submitted, session, { mode: 0o600, flag: 'wx' });
              appendFileSync(
                dir.eventsPath,
                JSON.stringify({
                  seq: 1,
                  type: 'session_started',
                  at: new Date().toISOString(),
                  session_id: session,
                  model: spec.model,
                }) + '\n',
              );
            } else if (readFileSync(submitted, 'utf8') !== session)
              throw Error('互動 Session 不符');
          } else if (consume(row)) return;
        }
        if (!start && n === 16 * 1024 * 1024) throw Error('單筆互動紀錄過大');
        offsets.set(file, offset + start);
      } finally {
        closeSync(fd);
      }
      if (bound) return;
    }
  };
}
