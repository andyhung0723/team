import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { findExecutable, pathForProjects } from '../src/executor/executable.ts';

test('給專案用的 PATH 拿掉套件附帶的指令目錄，其餘的與順序不變', () => {
  const path = [
    '/repos/control-plane/node_modules/.bin',
    '/usr/local/bin',
    '/cache/pnpm/dist/node-gyp-bin',
    '/repos/node_modules/.bin',
    '/usr/bin',
  ].join(':');

  assert.equal(pathForProjects(path), '/usr/local/bin:/cache/pnpm/dist/node-gyp-bin:/usr/bin');
  assert.equal(pathForProjects(''), '');
});

test('PATH 的相對路徑以呼叫當下的目錄解析，切換目錄後仍指向同一個檔案', (context) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'executable-test-')));
  const original = process.cwd();
  context.after(() => {
    process.chdir(original);
    rmSync(root, { recursive: true, force: true });
  });
  const tool = join(root, 'bin', 'tool');
  mkdirSync(join(root, 'bin'));
  writeFileSync(tool, '#!/bin/sh\n', { mode: 0o755 });

  process.chdir(root);
  const found = findExecutable('tool', 'bin:/usr/bin:/bin');
  process.chdir(original);
  assert.equal(found, tool);
});
