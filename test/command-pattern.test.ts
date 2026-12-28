import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  anyWordExcept,
  patternsForCommandsOutside,
} from '../src/executor/providers/command-pattern.ts';
import { matchesCommandPattern } from './executor-support.ts';

const REVIEWER_COMMANDS = ['git diff', 'git log', 'git show', 'git status', 'node --test'];

function isOutside(command: string, allowed: readonly string[]): boolean {
  return patternsForCommandsOutside(allowed).some((pattern) =>
    matchesCommandPattern(pattern, command),
  );
}

test('放行範圍以外的指令都會符合某一條樣式', () => {
  const outside = [
    'ls -la',
    'cat src/add.mjs',
    'git push',
    'git difftool HEAD',
    'git statusx',
    'gitk',
    'g',
    'node src/add.mjs',
    'node --tes',
    'node --testing',
    'nodemon',
    'npm test',
    'rm -rf .',
  ];

  for (const command of outside) {
    assert.ok(isOutside(command, REVIEWER_COMMANDS), `${command} 應該被涵蓋`);
  }
});

test('放行的指令不符合任何樣式，後面接什麼參數都一樣', () => {
  const inside = [
    'git diff',
    'git diff a1b2c3d e4f5a6b',
    'git log --oneline -3',
    'git show HEAD:src/add.mjs',
    'git status --short',
    'node --test',
    'node --test src/add.test.mjs',
  ];

  for (const command of inside) {
    assert.ok(!isOutside(command, REVIEWER_COMMANDS), `${command} 不該被涵蓋`);
  }
});

test('放行較短的開頭時，它底下更長的開頭不再另外限制', () => {
  const allowed = ['git', 'git diff'];

  assert.ok(!isOutside('git push', allowed));
  assert.ok(isOutside('gitk', allowed));
});

test('開頭裡的正規表示式符號照字面比對', () => {
  const allowed = ['./scripts/check.sh', 'pnpm test:unit', 'a+b (x)'];

  assert.ok(!isOutside('./scripts/check.sh --fast', allowed));
  assert.ok(isOutside('./scripts/checkXsh', allowed), '. 不能當成任意字元');
  assert.ok(!isOutside('pnpm test:unit', allowed));
  assert.ok(isOutside('pnpm test:e2e', allowed));
  assert.ok(!isOutside('a+b (x) y', allowed));
  assert.ok(isOutside('aab (x)', allowed), '+ 不能當成重複');
});

test('一個指令都沒放行：任何指令都符合', () => {
  assert.ok(isOutside('git status', []));
  assert.ok(isOutside('x', []));
});

test('比放行的開頭還短的指令不在涵蓋範圍內', () => {
  assert.ok(!isOutside('git', REVIEWER_COMMANDS));
  assert.ok(!isOutside('node', REVIEWER_COMMANDS));
});

test('樣式只用 RE2 也支援的語法：沒有 lookahead、沒有非捕獲群組', () => {
  for (const pattern of patternsForCommandsOutside(REVIEWER_COMMANDS)) {
    assert.doesNotMatch(pattern, /\(\?/);
  }
});

test('不是名單上的詞：前綴、延伸、空字串都算不是', () => {
  const pattern = new RegExp(`^${anyWordExcept(['diff', 'log'])}$`);

  for (const word of ['', 'd', 'dif', 'diffs', 'difftool', 'lo', 'logs', 'show', '--diff']) {
    assert.match(word, pattern);
  }
  for (const word of ['diff', 'log']) {
    assert.doesNotMatch(word, pattern);
  }
});
