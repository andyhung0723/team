import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentEvent } from '../src/executor/agent-event.ts';
import { EventFollower } from '../src/executor/event-follower.ts';

function message(seq: number, text: string): AgentEvent {
  return { seq, at: '2026-12-15T06:00:00.000Z', type: 'message', text };
}

function eventsFile(context: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'event-follower-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'events.ndjson');
}

test('檔案還不存在時不出錯，之後寫進來的事件照順序交出', async (context) => {
  const path = eventsFile(context);
  const seen: AgentEvent[] = [];
  const follower = new EventFollower(path, (event) => seen.push(event));

  follower.start();
  await delay(300);
  appendFileSync(path, `${JSON.stringify(message(0, '一'))}\n`);
  appendFileSync(path, `${JSON.stringify(message(1, '二'))}\n`);
  await follower.finish();

  assert.deepEqual(seen, [message(0, '一'), message(1, '二')]);
});

test('寫到一半的行（斷在多位元組字元中間）等補完才交出，不會交出亂碼', async (context) => {
  const path = eventsFile(context);
  const seen: AgentEvent[] = [];
  const follower = new EventFollower(path, (event) => seen.push(event));
  const line = Buffer.from(`${JSON.stringify(message(0, '繁體中文內容'))}\n`);
  const middleOfCharacter = line.indexOf(Buffer.from('體')) + 1;

  appendFileSync(path, line.subarray(0, middleOfCharacter));
  follower.start();
  await delay(600);
  assert.deepEqual(seen, []);

  appendFileSync(path, line.subarray(middleOfCharacter));
  await follower.finish();
  assert.deepEqual(seen, [message(0, '繁體中文內容')]);
});

test('格式不對的行略過，不影響其他事件；finish 之後不再讀', async (context) => {
  const path = eventsFile(context);
  const seen: AgentEvent[] = [];
  const follower = new EventFollower(path, (event) => seen.push(event));

  appendFileSync(path, 'not json\n{"type":"message"}\n\n');
  appendFileSync(path, `${JSON.stringify(message(3, '有效'))}\n`);
  await follower.finish();
  appendFileSync(path, `${JSON.stringify(message(4, '太晚'))}\n`);
  await delay(600);

  assert.deepEqual(seen, [message(3, '有效')]);
});
