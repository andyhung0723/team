import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { flow, levels, stopsForApproval, type Level } from '../skills/team/scripts/flow.ts';
import { workflow } from '../skills/team/scripts/workflow.ts';

const index = readFileSync(join(import.meta.dirname, '../skills/team/stages/README.md'), 'utf8');
const byLevel = flow.filter(
  ({ needs }) =>
    new Set([needs.light, needs.standard, needs.complex]).size > 1 || needs.light === true,
);
const bySituation = flow.filter((step) => !byLevel.includes(step));

function table(markdown: string, firstColumn: string) {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`| ${firstColumn} `));
  assert.ok(start >= 0, `索引裡找不到「${firstColumn}」開頭的表格`);
  const cells = (line: string) =>
    line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
  const end = lines.findIndex((line, at) => at > start && !line.startsWith('|'));
  const [header, , ...rows] = lines.slice(start, end).map(cells);
  return {
    header: header!,
    rows: rows.map((row) => new Map(header!.map((key, at) => [key, row[at]!]))),
  };
}

/** 索引是給人和主對話看的，流程定義是給程式看的。這裡列出兩邊寫得不一樣的地方。 */
function mismatches(markdown: string) {
  const problems: string[] = [];
  const guide = table(markdown, '等級');
  const columns = guide.header.filter((name) => flow.some((step) => step.name === name));
  const expectedColumns = byLevel.map(({ name }) => name);
  if (columns.join() !== expectedColumns.join())
    problems.push(
      `等級表的步驟順序是 ${columns.join('、')}，流程定義是 ${expectedColumns.join('、')}`,
    );
  for (const [level, title] of Object.entries(levels) as [Level, string][]) {
    const row = guide.rows.find((cells) => cells.get('等級') === title);
    for (const { name, needs } of byLevel) {
      const need = needs[level];
      const expected = need === true ? '●' : need ? `○（${need}）` : '';
      const actual = row?.get(name) ?? '沒有這一格';
      if (actual !== expected)
        problems.push(`${title}的${name}：索引寫「${actual}」，流程定義是「${expected}」`);
    }
    const listed = row?.get('停下來等使用者')?.includes('核准') ?? false;
    const stops = stopsForApproval(level, ['plan']);
    if (listed !== stops)
      problems.push(
        `${title}的核准：索引寫${listed ? '要' : '不'}停，流程定義${stops ? '要' : '不'}停`,
      );
  }
  const stages = table(markdown, '階段').rows;
  const names = stages
    .map((row) => row.get('階段')!)
    .filter((name) => flow.some((s) => s.name === name));
  const expectedNames = flow.map(({ name }) => name);
  if (names.join() !== expectedNames.join())
    problems.push(`階段表的順序是 ${names.join('、')}，流程定義是 ${expectedNames.join('、')}`);
  for (const { name, needs } of bySituation) {
    const actual = stages.find((row) => row.get('階段') === name)?.get('什麼時候');
    if (actual !== needs.standard)
      problems.push(`${name}：索引寫「${actual}」，流程定義是「${needs.standard}」`);
  }
  return problems;
}

test('階段索引的表格和流程定義一樣', () => {
  assert.deepEqual(mismatches(index), []);
});

test('索引和定義對不上時，指出是哪個等級的哪一步', () => {
  const row = index.split('\n').find((line) => line.startsWith('| 標準 '))!;
  const cells = row.split('|');
  const review = table(index, '等級').header.indexOf('審查') + 1;
  const without = index.replace(row, cells.with(review, '  ').join('|'));
  assert.deepEqual(mismatches(without), ['標準的審查：索引寫「」，流程定義是「●」']);
  const design = index.split('\n').find((line) => line.startsWith('| 設計 '))!;
  const planReview = index.split('\n').find((line) => line.startsWith('| 審查規劃 '))!;
  const swapped = index
    .replace(design, 'TEMP')
    .replace(planReview, design)
    .replace('TEMP', planReview);
  assert.match(mismatches(swapped).join(), /階段表的順序/);
});

const auto = (
  signals: string[],
  options: { complex?: boolean; with?: string[]; without?: string[] } = {},
) => workflow('auto', signals, options.complex ?? false, 'auto', options);

test('每個等級走哪幾步，最後都有最後驗證，不再排補測試', () => {
  assert.deepEqual(auto(['light']).stages, ['implement', 'review', 'e2e']);
  assert.deepEqual(auto([]).stages, ['plan', 'implement', 'review', 'e2e']);
  assert.deepEqual(auto(['cross-module']).stages, ['plan', 'implement', 'review', 'e2e']);
  assert.deepEqual(auto(['sensitive']).stages, [
    'plan',
    'plan-review',
    'implement',
    'review',
    'security',
    'e2e',
  ]);
});

test('設計和繪圖排在審查規劃前面，不影響等級', () => {
  assert.deepEqual(auto(['sensitive', 'images', 'design']).stages, [
    'plan',
    'design',
    'draw',
    'plan-review',
    'implement',
    'review',
    'security',
    'e2e',
  ]);
  const light = auto(['light', 'design']);
  assert.equal(light.tier, 'light');
  assert.deepEqual(light.stages, ['design', 'implement', 'review', 'e2e']);
});

test('敏感或不可逆算完整，架構決策或方向不明算標準並多一步審查規劃', () => {
  for (const signal of ['sensitive', 'irreversible']) {
    const { tier, complex, stages } = auto([signal, 'light']);
    assert.deepEqual([tier, complex, stages.includes('security')], ['complex', true, true], signal);
  }
  for (const signal of ['architecture', 'ambiguous']) {
    const plan = auto([signal, 'light']);
    assert.equal(plan.tier, 'standard', signal);
    assert.equal(plan.complex, true, '模型強度和以前一樣');
    assert.deepEqual(plan.stages, ['plan', 'plan-review', 'implement', 'review', 'e2e'], signal);
    assert.deepEqual(
      auto([signal, 'light'], { complex: true }),
      plan,
      'route 回 complex 之後照規定加 --complex，等級不會跳上去',
    );
  }
});

test('瀏覽器不再決定有沒有最後驗證', () => {
  for (const signals of [['light'], [], ['sensitive']])
    assert.deepEqual(auto([...signals, 'browser']), auto(signals));
});

test('可以加一步或少一步，順序仍照流程定義', () => {
  assert.deepEqual(auto(['light'], { with: ['security', 'plan'] }).stages, [
    'plan',
    'implement',
    'review',
    'security',
    'e2e',
  ]);
  assert.deepEqual(auto([], { without: ['plan', 'e2e'] }).stages, ['implement', 'review']);
  assert.deepEqual(auto([], { with: ['review'] }).stages, auto([]).stages, '本來就有的不會重複');
});

test('拿掉實作、打錯字、同時加減同一步，或只剩審查規劃時拒絕', () => {
  assert.throws(() => auto([], { without: ['implement'] }), /實作一定要做.*e2e（最後驗證）/s);
  assert.throws(() => auto([], { without: ['final'] }), /沒有 final 這一步.*plan（規劃）/s);
  assert.throws(() => auto([], { with: ['test'] }), /沒有 test 這一步/);
  assert.throws(
    () => auto([], { with: ['security'], without: ['security'] }),
    /security.*加.*拿掉/,
  );
  assert.throws(() => auto(['light'], { with: ['plan-review'] }), /審查規劃需要先有規劃/);
  assert.throws(() => auto(['sensitive'], { without: ['plan'] }), /審查規劃需要先有規劃/);
});

test('solo 和小改還是主對話自己做', () => {
  assert.deepEqual(workflow('auto', ['sensitive'], true, 'solo').stages, []);
  assert.deepEqual(auto(['trivial']).stages, []);
});
