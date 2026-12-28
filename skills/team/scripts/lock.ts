import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const holderSchema = z.object({ pid: z.number().int().positive(), started: z.string() });

/** 測試和派工的 PATH 不一定有 ps，用絕對路徑。時區和語系固定，同一個程式每次問到的時間才會一樣。 */
function ps(...args: string[]) {
  try {
    const env = { LC_ALL: 'C', TZ: 'UTC' };
    return execFileSync('/bin/ps', args, { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return '';
  }
}

const startOf = (pid: number) => ps('-o', 'lstart=', '-p', String(pid)).trim();

function exists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 程式編號會重複使用，要連開始的時間一起比對。Linux 每次算出來的時間可能差一秒。 */
function isSameProcess({ pid, started }: z.infer<typeof holderSchema>) {
  if (!exists(pid)) return false;
  const now = startOf(pid);
  if (!started || !now) return true;
  return Math.abs(Date.parse(now) - Date.parse(started)) <= 2000;
}

const holderFile = (lock: string, turn: number) => join(lock, `holder-${turn}.json`);

/** 每接手一次就多一個 holder 檔，編號最大的是現在的持有人。 */
function lastTurn(lock: string) {
  try {
    const turns = readdirSync(lock).map((name) => Number(/^holder-(\d+)\.json$/.exec(name)?.[1]));
    return Math.max(0, ...turns.filter(Number.isInteger));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** 改版前的鎖沒有記是誰拿的，只能看有沒有同一個任務的派工還在跑。查進度和接續的指令不算。 */
function isDispatching(task: string) {
  const dispatch = new RegExp(
    `^\\s*\\d+ \\S*node( -\\S+)* \\S*scripts/team\\.ts (?!(continue|status|verify) ).*--task[ =]${task}( |$)`,
  );
  return ps('-axww', '-o', 'pid=,command=')
    .split('\n')
    .some((line) => dispatch.test(line) && Number.parseInt(line, 10) !== process.pid);
}

function isAlive(lock: string, turn: number, task: string) {
  if (!turn) return isDispatching(task);
  try {
    const holder = JSON.parse(readFileSync(holderFile(lock, turn), 'utf8'));
    return isSameProcess(holderSchema.parse(holder));
  } catch {
    return true; // 可能剛好寫到一半，寧可當成還在跑。
  }
}

/** 還有程式在處理這件任務。 */
export function isHeld(lock: string, task: string) {
  const turn = lastTurn(lock);
  return turn !== undefined && isAlive(lock, turn, task);
}

/**
 * 拿到任務的鎖，回傳放開用的函式。
 * 持有的程式已經不在時只有 takeOver 拿得到。同時接手靠「同一個檔名只能建立一次」分出先後。
 */
export function lockTask(lock: string, task: string, { takeOver = false } = {}) {
  let turn = 1;
  try {
    mkdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const last = lastTurn(lock) ?? 0;
    if (isAlive(lock, last, task)) throw Error('任務正在建立或執行中，請用 status 查看進度');
    if (!takeOver) throw Error(`上一次派工的程式中斷了，請先用 continue --task ${task} 接回那一次`);
    turn = last + 1;
  }
  const holder = { pid: process.pid, started: startOf(process.pid) };
  try {
    writeFileSync(holderFile(lock, turn), JSON.stringify(holder), { flag: 'wx', mode: 0o600 });
  } catch {
    throw Error('另一個指令剛接手這件任務，請用 status 查看進度');
  }
  return () => rmSync(lock, { recursive: true });
}
