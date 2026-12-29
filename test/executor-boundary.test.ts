import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const relativePath = /['"`](\.\.?\/[^'"`\n]+)['"`]/g;

/** 其他專案直接引用 src/executor，它再引用 src/workspace，所以整個 src 都不能用到 skills。 */
test('src 不引用 skills 的檔案', () => {
  const files = readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(root, 'src', name));
  const references = files.flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(relativePath)].map(([, target]) => ({
      file: relative(root, file),
      target: relative(root, resolve(dirname(file), target!)),
    })),
  );
  assert.ok(references.length > 0, '一個引用都沒找到，檢查沒有作用');
  assert.deepEqual(
    references.filter(({ target }) => target.startsWith('skills' + sep)),
    [],
  );
});
