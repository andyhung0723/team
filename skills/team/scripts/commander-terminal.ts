import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { commanderSession } from '../../../src/executor/team-mode.ts';

const HC_TIMEOUT_MS = 5_000;
const TITLE_NAME_LIMIT = 48;

interface OpenTerminal {
  address: string;
  agent?: string | null;
  title?: string | null;
}

/**
 * Codex 的指令由共用的背景 server 執行，環境變數裡的終端機是當初啟動 server 的那個，可能早就關了。
 * 改用對話名稱去對終端機標題。對不到或不只一個就不猜，回傳 undefined。
 */
export function codexTerminal(
  hcPath: string,
  commander: ReturnType<typeof commanderSession>,
): { address: string } | undefined {
  if (commander?.provider !== 'codex') return;
  try {
    const name = threadName(commander.sessionId);
    if (!name) return;
    const hc = (...args: string[]) =>
      JSON.parse(execFileSync(hcPath, args, { encoding: 'utf8', timeout: HC_TIMEOUT_MS }));
    const { terminals } = hc('ls', '--json') as { terminals: OpenTerminal[] };
    const showing = terminals
      .filter(({ agent }) => agent === 'codex')
      .map(({ address }) => hc('get', '--json', address) as OpenTerminal)
      .filter(({ title }) => title && showsThread(title, name));
    return showing.length === 1 ? { address: showing[0]!.address } : undefined;
  } catch {
    return undefined;
  }
}

/** 改名會在檔案最後多一行，以最後一筆為準。 */
function threadName(id: string): string | undefined {
  const home = process.env.CODEX_HOME ?? join(homedir(), '.codex');
  const line = readFileSync(join(home, 'session_index.jsonl'), 'utf8')
    .split('\n')
    .findLast((line) => line.includes(id));
  return line && (JSON.parse(line) as { thread_name?: string }).thread_name;
}

/** Codex 的標題用 | 隔開各項，最前面可能有轉動的點，名稱太長會截短。 */
function showsThread(title: string, name: string): boolean {
  const items = title.replace(/^[\u2800-\u28ff●] /, '');
  return `| ${items} |`.includes(`| ${shortened(name)} |`);
}

function shortened(name: string): string {
  const characters = [...new Intl.Segmenter().segment(name)].map(({ segment }) => segment);
  if (characters.length <= TITLE_NAME_LIMIT) return name;
  return characters.slice(0, TITLE_NAME_LIMIT - 3).join('') + '...';
}
