import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { roles } from '../skills/team/scripts/config.ts';
import { guideFile, stages as stageNames } from '../skills/team/scripts/guide.ts';
import { workflow } from '../skills/team/scripts/workflow.ts';

const skills = resolve(import.meta.dirname, '../skills');
const skill = join(skills, 'team');
const stages = join(skill, 'stages');
const references = join(skill, 'references');
const read = (path: string) => readFileSync(path, 'utf8');

/** 說明會整份帶進簡報，要留位置給這次的材料。 */
const MAX_STAGE_LENGTH = 3_000;
/** 每次用 Team 都會整份讀進去，少用的寫在 references。 */
const MAX_SKILL_LENGTH = 4_500;

test('每個 Team 角色都有階段說明，每份說明都列在索引', () => {
  const index = read(join(stages, 'README.md'));
  for (const role of roles) assert.ok(existsSync(guideFile(role)), role);
  for (const file of readdirSync(stages).filter((name) => name !== 'README.md')) {
    assert.ok(index.includes(`(${file})`), `${file} 沒有列在索引`);
    assert.ok(read(join(stages, file)).length <= MAX_STAGE_LENGTH, `${file} 太長`);
  }
});

test('說明裡的相對連結都指得到檔案', () => {
  const documents = [
    join(skill, 'SKILL.md'),
    ...['stages', 'templates', 'references'].flatMap((folder) =>
      readdirSync(join(skill, folder)).map((name) => join(skill, folder, name)),
    ),
  ];
  for (const document of documents)
    for (const [, target] of read(document).matchAll(/\]\((?!https?:|#)([^)#]+)[^)]*\)/g))
      assert.ok(existsSync(resolve(dirname(document), target!)), `${document} → ${target}`);
});

test('SKILL.md 只留每次都要用的，其他三份寫清楚什麼時候讀', () => {
  const entry = read(join(skill, 'SKILL.md'));
  assert.ok(entry.length <= MAX_SKILL_LENGTH, `SKILL.md 有 ${entry.length} 字元`);
  const listed = [
    ...entry.matchAll(/^\| \S.* \| `\$\{CLAUDE_SKILL_DIR\}\/references\/(\S+)` +\|$/gm),
  ];
  assert.deepEqual(listed.map(([, file]) => file).sort(), [
    'begin.md',
    'dispatch.md',
    'settings.md',
  ]);
  assert.deepEqual(readdirSync(references).sort(), ['begin.md', 'dispatch.md', 'settings.md']);
});

test('Claude Code 只代換 SKILL.md 裡的變數，其他檔案不能用', () => {
  for (const folder of ['stages', 'templates', 'references'])
    for (const file of readdirSync(join(skill, folder)))
      assert.doesNotMatch(read(join(skill, folder, file)), /\$\{CLAUDE_/, file);
});

test('程式認得的階段和說明的檔案一致', () => {
  const files = readdirSync(stages).filter((name) => name !== 'README.md');
  assert.deepEqual([...stageNames].map((name) => name + '.md').sort(), files.sort());
});

test('repo 只附 team，其他 skill 由使用的人自己裝', () => {
  assert.deepEqual(
    readdirSync(skills).filter((name) => !name.startsWith('.')),
    ['team'],
  );
});

test('說明照專案的主分支，不寫死名稱', () => {
  for (const file of readdirSync(stages))
    assert.doesNotMatch(read(join(stages, file)), /\bmain\b|\bmaster\b/, file);
});

test('說明不叫人執行要另外裝的用字檢查，由設定的 skill 決定', () => {
  for (const file of readdirSync(stages)) assert.doesNotMatch(read(join(stages, file)), /zhtw/i);
  assert.match(read(join(stages, 'final-check.md')), /設定了查用字的 skill/);
});

test('說明不指定規格的語言，也不寫某個人才有的檔案和工作項目層級', () => {
  for (const folder of ['stages', 'templates'])
    for (const file of readdirSync(join(skill, folder)))
      assert.doesNotMatch(
        read(join(skill, folder, file)),
        /用中文|附上中文|中文的長度|REVIEW-RULES|\.work\/|Story|--schema full/,
        file,
      );
});

test('使用者自己的規則也蓋過說明，和專案的不一樣時照專案', () => {
  const index = read(join(stages, 'README.md'));
  assert.match(index, /CLAUDE\.md.*蓋過這裡的做法.*照專案/);
});

test('動手的階段都說清楚什麼算遠端', () => {
  for (const file of ['README.md', 'implement.md'])
    assert.match(read(join(stages, file)), /SSH tunnel.*127\.0\.0\.1/, file);
  assert.match(read(join(stages, 'deliver.md')), /什麼算遠端.*\(README\.md\)/);
});

test('要別人核准的 repo，試用通過也不會自己合併', () => {
  assert.match(read(join(stages, 'deliver.md')), /REVIEW_REQUIRED.*轉成 ready 就停/);
});

test('驗證前先確認登入的是誰', () => {
  assert.match(read(join(stages, 'final-check.md')), /登入的是不是簡報給的測試帳號/);
});

test('輕量碰到方向不確定，說明和程式一樣改走標準', () => {
  assert.equal(workflow('auto', ['light', 'ambiguous'], false).tier, 'standard');
  const [direction] = read(join(stages, 'README.md')).match(/^3\. \*\*方向確不確定\*\*.*$/m)!;
  assert.match(direction, /輕量.*改走標準/);
  assert.doesNotMatch(direction, /不影響等級/);
});

test('審查規劃還沒有規格檔案時，審 Team 帶來的完整規劃', () => {
  assert.match(read(join(stages, 'plan-review.md')), /還沒寫成檔案.*完整規劃/);
});

test('請使用者試用時，先說「試用通過」就會合併', () => {
  assert.match(read(join(stages, 'deliver.md')), /停下來等試用.*「試用通過」.*合併/);
});
