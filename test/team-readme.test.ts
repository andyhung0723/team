import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { candidates, roles, type Role, type Route } from '../skills/team/scripts/config.ts';
import { flow, levels, stopsForApproval, type Level } from '../skills/team/scripts/flow.ts';

interface Readme {
  file: string;
  names: Record<Role, string>;
  levels: Record<Level, string>;
  modelHeading: string;
  separator: string;
  same: RegExp;
  approval: string;
}

const chinese: Readme = {
  file: 'README.zh-TW.md',
  names: {
    explore: '理解專案',
    search: '搜尋',
    research: '研究',
    debug: '除錯',
    discuss: '討論',
    plan: '規劃',
    'plan-review': '審查規劃',
    design: '設計',
    draw: '繪圖',
    implement: '實作',
    test: '測試',
    e2e: '最後驗證',
    review: '審查',
    security: '資安審查',
  },
  levels,
  modelHeading: '預設模型',
  separator: '、',
  same: /^相同/,
  approval: '你核准',
};

const english: Readme = {
  file: 'README.md',
  names: {
    explore: 'Understand',
    search: 'Search',
    research: 'Research',
    debug: 'Debug',
    discuss: 'Discuss',
    plan: 'Plan',
    'plan-review': 'Plan review',
    design: 'Design',
    draw: 'Draw',
    implement: 'Implement',
    test: 'Test',
    e2e: 'Final check',
    review: 'Review',
    security: 'Security review',
  },
  levels: { trivial: 'Small fix', light: 'Light', standard: 'Standard', complex: 'Full' },
  modelHeading: 'Default models',
  separator: ', ',
  same: /^Same/,
  approval: 'You approve',
};

const read = (file: string) => readFileSync(join(import.meta.dirname, '..', file), 'utf8');

const commandBlocks = (text: string) =>
  [...text.matchAll(/^ *```bash\n(.*?)^ *```/gms)].map(([, block]) => block!);

function modelTable({ file, modelHeading, separator }: Readme) {
  const [, body] = read(file).match(new RegExp(`^### ${modelHeading}\\n(.*?)^#`, 'ms')) ?? [];
  assert.ok(body, `${file} 找不到「${modelHeading}」`);
  const rows = [...body.matchAll(/^\| ([^|]+)\| ([^|]+)\| ([^|]+)\|$/gm)].slice(2);
  return new Map(
    rows.flatMap(([, who, normal, complex]) =>
      who!
        .trim()
        .split(separator)
        .map((name) => [name, { normal: normal!.trim(), complex: complex!.trim() }] as const),
    ),
  );
}

test('最後驗證的內建模型是 sol，和審查的模型不同', () => {
  const [first] = candidates.e2e.normal;
  assert.deepEqual(first, { model: 'sol', effort: 'medium' });
  assert.notEqual(candidates.review.normal[0]!.model, first!.model);
});

test('中文 README 的步驟名稱和流程定義一致', () => {
  for (const { role, name } of flow) assert.equal(chinese.names[role], name);
});

for (const readme of [chinese, english]) {
  const { file, names, same, approval } = readme;

  test(`${file} 的預設模型和程式的候選順序一致`, () => {
    const table = modelTable(readme);
    assert.deepEqual([...table.keys()].sort(), Object.values(names).sort());
    for (const role of roles) {
      const { normal, complex } = table.get(names[role])!;
      const listed = (routes: Route[]) =>
        routes.map(({ model, effort }) => `${model} ${effort}`).join(' → ');
      const order: { normal: Route[]; complex?: Route[] } = candidates[role];
      assert.equal(normal, listed(order.normal), names[role]);
      if (order.complex) assert.equal(complex, listed(order.complex), `${names[role]}的複雜`);
      else assert.match(complex, same, `${names[role]}的複雜`);
    }
  });

  test(`${file} 的安裝指令在全新的家目錄也跑得起來，解除安裝只拿掉連結`, (t) => {
    const home = mkdtempSync(join(tmpdir(), 'team-readme-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const repo = resolve(import.meta.dirname, '..');
    const runLines = (command: string) => {
      const lines = read(file)
        .split('\n')
        .filter((line) => line.includes(command));
      execFileSync('/bin/sh', ['-ec', lines.join('\n')], { cwd: repo, env: { HOME: home } });
    };
    const skill = join(repo, 'skills/team/SKILL.md');
    const links = ['.claude', '.agents'].map((client) => join(home, client, 'skills/team'));
    runLines('ln -s');
    for (const link of links)
      assert.equal(realpathSync(join(link, 'SKILL.md')), realpathSync(skill));
    runLines('rm -f');
    assert.deepEqual(links.filter(existsSync), []);
    assert.ok(existsSync(skill));
  });

  test(`${file} 的等級步驟和流程定義一致`, () => {
    for (const [level, title] of Object.entries(readme.levels) as [Level, string][]) {
      const steps = flow.filter(({ needs }) => needs[level] === true).map(({ role }) => role);
      const stops = stopsForApproval(level, steps);
      const expected = steps
        .flatMap((role) => (role === 'implement' && stops ? [approval, names[role]] : names[role]))
        .join(' → ');
      const [, listed] =
        read(file).match(new RegExp(`^- \\*\\*${title}\\*\\*[：:] ?(.+)$`, 'm')) ?? [];
      assert.equal(listed, expected, title);
    }
  });
}

// macOS 預設的 zsh 不認得貼上的「# 註解」，會把它當成指令的參數
for (const file of [chinese.file, english.file, 'docs/runtime.md']) {
  test(`${file} 的指令裡沒有註解`, () => {
    const blocks = commandBlocks(read(file));
    assert.ok(blocks.length > 0);
    for (const block of blocks) assert.doesNotMatch(block, /(^|\s)#\s/m);
  });
}

test('兩份 README 的段落、指令和連結一致', () => {
  const outline = ({ file }: Readme) => {
    const text = read(file);
    const prose = text.replace(/^```.*?^```/gms, '');
    return {
      headings: [...prose.matchAll(/^#+(?= )/gm)].map(([level]) => level),
      commands: commandBlocks(text),
      links: [...prose.matchAll(/\]\(([^)#][^)]*)\)/g)]
        .map(([, target]) => target!)
        .filter((target) => ![chinese.file, english.file].includes(target)),
    };
  };
  assert.deepEqual(outline(english), outline(chinese));
});
