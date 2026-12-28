import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isHeld, lockTask } from '../skills/team/scripts/lock.ts';

const LOCK_MODULE = fileURLToPath(new URL('../skills/team/scripts/lock.ts', import.meta.url));

function lockPath(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'team-lock-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'active');
}
function heldBy(lock: string, holder: object) {
  mkdirSync(lock);
  writeFileSync(join(lock, 'holder-1.json'), JSON.stringify(holder));
}

test('程式還在跑，再派和接手都拒絕，放開之後才拿得到', (t) => {
  const lock = lockPath(t);
  const release = lockTask(lock, 'demo');
  assert.ok(isHeld(lock, 'demo'));
  assert.throws(() => lockTask(lock, 'demo'), /執行中/);
  assert.throws(() => lockTask(lock, 'demo', { takeOver: true }), /執行中/);
  release();
  assert.ok(!existsSync(lock));
  lockTask(lock, 'demo')();
});

test('程式已經不在，或編號被別的程式拿去用，只有接手拿得到', (t) => {
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  for (const pid of [gone, process.pid]) {
    const lock = lockPath(t);
    heldBy(lock, { pid, started: 'Thu Jan  1 00:00:00 1970' });
    assert.ok(!isHeld(lock, 'demo'));
    assert.throws(() => lockTask(lock, 'demo'), /continue/);
    const release = lockTask(lock, 'demo', { takeOver: true });
    assert.ok(isHeld(lock, 'demo'));
    release();
    assert.ok(!existsSync(lock));
  }
});

test('持有人的紀錄讀不懂，當成還在跑', (t) => {
  const lock = lockPath(t);
  mkdirSync(lock);
  writeFileSync(join(lock, 'holder-1.json'), '');
  assert.ok(isHeld(lock, 'demo'));
});

test('問不到開始時間的環境，程式還在就當成還在跑', (t) => {
  const lock = lockPath(t);
  heldBy(lock, { pid: process.pid, started: '' });
  assert.ok(isHeld(lock, 'demo'));
});

test('改版前的鎖沒有記是誰，看有沒有同一個任務的派工還在跑', async (t) => {
  const lock = lockPath(t);
  mkdirSync(lock);
  assert.ok(!isHeld(lock, 'legacy-lock-demo'));
  const script = join(lock, '../scripts/team.ts');
  mkdirSync(join(lock, '../scripts'));
  writeFileSync(script, 'console.log(1); setTimeout(() => {}, 20000);');
  const running = async (command: string, args: string[]) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => child.kill('SIGKILL'));
    await new Promise((resolve) => child.stdout.once('data', resolve));
  };
  const asShell = `echo 1; sleep 20; : node ${script} continue --task legacy-lock-demo`;
  await running('/bin/sh', ['-c', asShell]);
  await running(process.execPath, [script, 'status', '--task', 'legacy-lock-demo']);
  assert.ok(!isHeld(lock, 'legacy-lock-demo'), '外層的 shell 和查進度的不算');
  await running(process.execPath, [script, 'review', '--task', 'legacy-lock-demo']);
  assert.ok(isHeld(lock, 'legacy-lock-demo'));
  assert.ok(!isHeld(lock, 'legacy-lock'), '名稱只有開頭一樣的是別的任務');
});

test('同時接手只有一個成功', async (t) => {
  const lock = lockPath(t);
  heldBy(lock, { pid: 999_999, started: 'gone' });
  const script = `
    const { lockTask } = await import(${JSON.stringify(LOCK_MODULE)});
    try { lockTask(${JSON.stringify(lock)}, 'demo', { takeOver: true }); console.log('got'); }
    catch { console.log('refused'); }
    setTimeout(() => {}, 1500);`;
  const contenders = Array.from({ length: 6 }, () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script]);
    return new Promise<string>((resolve) =>
      child.stdout.once('data', (chunk) => resolve(String(chunk).trim())),
    );
  });
  const results = await Promise.all(contenders);
  assert.equal(results.filter((result) => result === 'got').length, 1, results.join());
});
