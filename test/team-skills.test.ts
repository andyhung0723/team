import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createSandbox } from './team-cli-support.ts';
import { setup as createSettings } from './team-settings-support.ts';

const HEADLESS = ['--runtime', 'headless'];
const repoSkills = resolve(import.meta.dirname, '../skills');
const stagesDir = join(repoSkills, 'team/stages');

type Listed = Record<string, { name: string; source: string; path: string | null }[]>;
const namesIn = (skills: Listed) =>
  Object.fromEntries(
    Object.entries(skills).map(([stage, list]) => [stage, list.map(({ name }) => name)]),
  );

/** 清單的每一行，不管前面的說明怎麼寫。 */
const listIn = (text: string) =>
  text
    .split(/^## 這個階段的 skill$/m)[1]
    ?.split('\n')
    .filter((line) => line.startsWith('- ')) ?? [];

const skillFile = (name: string, description = `${name} 的說明`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

function setup(t: TestContext) {
  const settings = createSettings(t);
  const { ok, home, write } = settings;
  const skills = (...flags: string[]): Listed => ok(['config', 'skills', ...flags]).skills;
  const install = (name: string, folder = '.claude', description?: string) =>
    write(join(home, folder, 'skills', name, 'SKILL.md'), skillFile(name, description));
  return { ...settings, skills, install };
}

test('沒設過就一個 skill 都沒有，流程照樣能派工', (t) => {
  const { ok, skills } = setup(t);
  assert.deepEqual(skills(), {});
  assert.doesNotMatch(ok(['guide', 'implement']), /這個階段的 skill/);
  assert.equal(ok(['implement', '--task', 'x', '--dry-run']).role, 'implement');
});

test('帳號、專案共用、專案個人的 skill 加在一起，每一層都能加入、拿掉和重設', (t) => {
  const { ok, skills, profileFile, project } = setup(t);
  const implement = () => skills().implement?.map(({ name, source }) => [name, source]);
  ok(['config', 'skills', 'add', 'implement', 'mine', 'other']);
  ok(['config', 'skills', 'add', 'final-check', 'other']);
  ok(['config', 'skills', 'add', 'implement', 'team-a', 'team-b', '--shared']);
  ok(['config', 'skills', 'add', 'implement', 'here', '--project']);
  assert.deepEqual(implement(), [
    ['mine', 'profile'],
    ['other', 'profile'],
    ['team-a', 'shared'],
    ['team-b', 'shared'],
    ['here', 'project'],
  ]);
  assert.deepEqual(JSON.parse(readFileSync(profileFile('skills.json'), 'utf8')), {
    implement: ['mine', 'other'],
    'final-check': ['other'],
  });
  assert.deepEqual(JSON.parse(readFileSync(join(project, '.team/config.json'), 'utf8')), {
    skills: { implement: ['team-a', 'team-b'] },
  });

  ok(['config', 'skills', 'remove', 'implement', 'other', '--shared']);
  ok(['config', 'skills', 'remove', 'implement', 'mine', '--project']);
  ok(['config', 'skills', 'remove', 'implement', 'team-b', '--shared']);
  assert.deepEqual(namesIn(skills()).implement, ['team-a', 'here']);
  assert.deepEqual(namesIn(skills())['final-check'], ['other'], '別的階段不變');
  ok(['config', 'skills', 'add', 'implement', 'other', '--project']);
  assert.ok(namesIn(skills()).implement!.includes('other'), '下一層可以加回來');
  ok(['config', 'skills', 'add', 'implement', 'mine', '--project']);
  assert.deepEqual(
    JSON.parse(readFileSync(ok(['config', 'skills', 'reset', 'draw', '--project']).file, 'utf8')),
    { implement: ['here', 'other', 'mine'] },
    '加回同一層拿掉的，不會兩個都留著',
  );

  ok(['config', 'skills', 'reset', 'implement', '--project']);
  assert.deepEqual(namesIn(skills()).implement, ['mine', 'team-a']);
  ok(['config', 'skills', 'reset', 'all', '--shared']);
  assert.equal(existsSync(join(project, '.team/config.json')), false);
  ok(['config', 'skills', 'reset', 'all', '--dry-run']);
  assert.deepEqual(namesIn(skills()).implement, ['mine', 'other']);
  ok(['config', 'skills', 'reset', 'all']);
  assert.deepEqual(skills(), {});
});

test('每個 profile 只讀自己的帳號設定', (t) => {
  const { ok, skills } = setup(t);
  ok(['config', 'skills', 'add', 'design', 'for-personal']);
  ok(['config', 'skills', 'add', 'design', 'for-work', '--profile', 'work']);
  assert.deepEqual(namesIn(skills()).design, ['for-personal']);
  assert.deepEqual(namesIn(skills('--profile', 'work')).design, ['for-work']);
});

test('共用檔的模型和 skill 各改各的，不會互相蓋掉', (t) => {
  const { ok, fail, project, shared } = setup(t);
  const file = () => JSON.parse(readFileSync(join(project, '.team/config.json'), 'utf8'));
  const review = { model: 'carbon', effort: 'high' };
  ok(['config', 'set', 'review', 'carbon', 'high', '--shared']);
  const { notes } = ok(['config', 'skills', 'add', 'design', 'shapes', '--shared']);
  assert.match(notes.join(), /commit/);
  assert.match(notes.join(), /沒有裝 shapes/);
  assert.deepEqual(file(), { roles: { review }, skills: { design: ['shapes'] } });
  ok(['config', 'reset', 'all', '--shared']);
  assert.deepEqual(file(), { skills: { design: ['shapes'] } });
  ok(['config', 'set', 'review', 'carbon', 'high', '--shared']);
  ok(['config', 'skills', 'reset', 'design', '--shared']);
  assert.deepEqual(file(), { roles: { review } });
  shared('{"skills": SECRET');
  fail(['config', 'skills', 'add', 'design', 'shapes', '--shared'], /\.team\/config\.json/);
  for (const command of [
    ['config', 'skills', 'reset', 'all', '--shared'],
    ['config', 'reset', 'all', '--shared'],
  ]) {
    shared({ roles: { review }, approval: 'auto' });
    assert.match(ok([...command, '--dry-run']).notes.join(), /整份/);
    assert.match(ok(command).notes.join(), /整份.*模型和 skill/);
    assert.equal(existsSync(join(project, '.team/config.json')), false, '壞掉的檔案清得掉');
  }
  assert.doesNotMatch(ok(['config', 'skills', 'reset', 'all', '--shared']).notes.join(), /整份/);
});

test('階段或名稱寫錯就拒絕，不改檔案', (t) => {
  const { ok, fail, profileFile } = setup(t);
  for (const [args, message] of [
    [['add', 'coding', 'x'], /implement/],
    [['add', 'implement'], /config skills/],
    [['add', 'implement', '../../etc'], /名稱/],
    [['add', 'implement', '!mine'], /名稱/],
    [['add', 'implement', 'Has Space'], /名稱/],
    [['remove', 'implement', 'nope'], /沒有 nope/],
    [['drop', 'implement', 'x'], /config skills/],
    [['add', 'implement', 'x', '--shared', '--project'], /同時/],
  ] as const) {
    fail(['config', 'skills', ...args], message);
  }
  assert.equal(existsSync(profileFile('skills.json')), false);
  ok(['config', 'skills', 'add', 'e2e', 'by-role-name']);
  assert.deepEqual(JSON.parse(readFileSync(profileFile('skills.json'), 'utf8')), {
    'final-check': ['by-role-name'],
  });
});

test('guide 印出整份說明和 skill 清單，附說明和完整路徑，solo 也能用', (t) => {
  const { ok, install, home } = setup(t);
  install('mine', '.claude', '>-\n  第一行，\n  第二行。\n  "引號"');
  install('from-codex', '.codex', '"雙引號包起來"');
  ok(['config', 'skills', 'add', 'review', 'mine', 'from-codex']);
  ok(['config', 'mode', 'solo']);
  const guide: string = ok(['guide', 'review']);
  assert.match(guide, /^# 審查\n/);
  assert.match(guide, /^## 退回之後，主對話怎麼處理$/m, '主對話要看得到自己的段落');
  const root = realpathSync(home);
  assert.deepEqual(listIn(guide), [
    `- [mine](${root}/.claude/skills/mine/SKILL.md)：第一行， 第二行。 "引號"`,
    `- [from-codex](${root}/.codex/skills/from-codex/SKILL.md)：雙引號包起來`,
  ]);
  assert.equal(ok(['guide', 'e2e']), ok(['guide', 'final-check']), '角色名稱也認得');
  assert.match(ok(['guide']), /^# 開發流程：等級和階段\n/);
  assert.equal(listIn(ok(['guide', 'plan'])).length, 0);
  assert.doesNotMatch(ok(['guide', 'plan']), /這個階段的 skill/);
});

test('不認得的階段列出可用的', (t) => {
  const { fail } = setup(t);
  fail(['guide', 'coding'], /implement.*final-check/s);
  fail(['guide', 'plan', 'review'], /guide/);
});

test('派給 Worker 的清單和 guide 一樣，不帶只給主對話看的段落', (t) => {
  const sandbox = createSandbox(t);
  const { write } = createSettings(t);
  const ok = (args: string[], input = '') => {
    const { status, stdout, stderr } = sandbox.call(args, input);
    assert.equal(status, 0, stderr);
    return { stdout, stderr };
  };
  write(join(sandbox.home, '.claude-work/skills/mine/SKILL.md'), skillFile('mine'));
  ok(['config', 'tools', 'claude']);
  for (const stage of ['implement', 'final-check'])
    ok(['config', 'skills', 'add', stage, 'mine', 'not-installed']);
  for (const [role, input] of [
    ['implement', 'brief'],
    ['e2e', 'checked-fixture'],
  ] as const) {
    const list = listIn(ok(['guide', role]).stdout);
    const { stderr } = ok([role, ...HEADLESS, '--task', role], input);
    const brief = sandbox.received().at(-1)!.stdin;
    assert.equal(list.length, 1, role);
    assert.deepEqual(listIn(brief), list, role);
    assert.doesNotMatch(brief, /not-installed|^## .*主對話/m, role);
    assert.equal(stderr.match(/not-installed/g)?.length, 1, '提醒一次，照樣派工');
  }
});

test('Worker 讀得到清單上的 skill，但不能改', (t) => {
  const sandbox = createSandbox(t);
  const { write, home: elsewhere } = createSettings(t);
  // 帳號裡的 skill 常常是連到別的 repo 的連結，要開放的是真正的位置。
  write(join(elsewhere, 'repo/linked/SKILL.md'), skillFile('linked'));
  mkdirSync(join(sandbox.home, '.claude-work/skills'), { recursive: true });
  symlinkSync(join(elsewhere, 'repo/linked'), join(sandbox.home, '.claude-work/skills/linked'));
  const call = (...args: string[]) => sandbox.call(args, 'brief');
  call('config', 'tools', 'claude');
  call('config', 'skills', 'add', 'implement', 'linked');
  const { status, stderr } = call('implement', ...HEADLESS, '--task', 'demo');
  assert.equal(status, 0, stderr);
  const { args } = sandbox.received().at(-1)!;
  const linked = join(realpathSync(elsewhere), 'repo/linked');
  const opened = args.filter((_, index) => args[index - 1] === '--add-dir');
  assert.deepEqual(opened, [repoSkills, linked]);
  assert.ok(args.includes(`Edit(/${linked}/**)`));
});

test('只在目前 profile 裡找，沒裝的提醒一次就繼續', (t) => {
  const { ok, skills, install, write, home } = setup(t);
  install('only-work', '.claude-work');
  write(join(home, '.claude-work/skills/both/SKILL.md'), skillFile('both'));
  ok(['config', 'skills', 'add', 'design', 'only-work', 'nowhere']);
  assert.deepEqual(
    skills().design!.map(({ path }) => path),
    [null, null],
    '別的 profile 有裝，或只是放在 Team 的 repo 裡，都不算',
  );
  const guide: string = ok(['guide', 'design']);
  assert.equal(listIn(guide).length, 0);
  assert.match(guide, /沒有裝 only-work、nowhere/);
  assert.match(guide, /繼續/);
});

test('外掛裡的 skill 只列開著的，主對話看得到，Worker 不帶', (t) => {
  const sandbox = createSandbox(t);
  const { write } = createSettings(t);
  const account = join(sandbox.home, '.claude-work');
  const plugin = (name: string, manifest: object, skill: string) => {
    const installPath = join(account, 'plugins/cache/market', name, '1.0.0');
    write(join(installPath, '.claude-plugin/plugin.json'), { name, ...manifest });
    write(join(installPath, skill, 'SKILL.md'), skillFile(name));
    return [`${name}@market`, [{ scope: 'user', installPath }]] as const;
  };
  const plugins = Object.fromEntries([
    plugin('usual', {}, 'skills/usual'),
    plugin('custom', { skills: ['./.claude/skills/custom'] }, '.claude/skills/custom'),
    plugin('closed', {}, 'skills/closed'),
  ]);
  plugin('leftover', {}, 'skills/leftover');
  write(join(account, 'plugins/installed_plugins.json'), { version: 2, plugins });
  write(join(account, 'settings.json'), {
    enabledPlugins: { 'usual@market': true, 'custom@market': true, 'closed@market': false },
  });
  const codex = join(sandbox.home, '.codex-work');
  write(
    join(codex, 'config.toml'),
    '[plugins."from-codex@market"]\nenabled = true\n\n[plugins."off@market"]\nenabled = false\n',
  );
  for (const name of ['from-codex', 'off'])
    write(join(codex, `plugins/cache/market/${name}/abc/skills/${name}/SKILL.md`), skillFile(name));

  const call = (...args: string[]) => sandbox.call(args, 'brief');
  call('config', 'tools', 'claude');
  const added = ['usual', 'custom', 'closed', 'leftover', 'from-codex', 'off'];
  assert.equal(call('config', 'skills', 'add', 'implement', ...added).status, 0);
  const guide = call('guide', 'implement').stdout;
  const plugged = listIn(guide).filter((line) => line.includes('外掛'));
  assert.deepEqual(
    plugged.map((line) => /\[([\w-]+)\]/.exec(line)?.[1]),
    ['usual', 'custom', 'from-codex'],
  );
  assert.match(guide, /沒有裝 closed、leftover、off/);
  const { status, stderr } = call('implement', ...HEADLESS, '--task', 'demo');
  assert.equal(status, 0, stderr);
  assert.doesNotMatch(sandbox.received().at(-1)!.stdin, /usual|custom|from-codex/);
  assert.match(stderr, /外掛.*usual/, '派工的人知道 Worker 沒拿到');
});

test('專案檔的 skill 只能寫名稱，寫成路徑或別的東西就在派工前停下來', (t) => {
  const { ok, fail, shared } = setup(t);
  for (const value of [
    ['/etc/private-place'],
    ['../private-place'],
    ['~/private-place'],
    [{ name: 'private-place', path: '/etc' }],
    'private-place',
  ]) {
    shared({ skills: { implement: value } });
    const message = fail(['implement', '--task', 'x', '--dry-run'], /\.team\/config\.json/);
    assert.match(message, /skills\.implement.*名稱/);
    assert.doesNotMatch(message, /private-place/);
    assert.equal(ok(['config', 'show']).problems.length, 1);
    const guide: string = ok(['guide', 'implement']);
    assert.match(guide, /^# 實作/, '說明還是印得出來');
    assert.match(guide, /設定有問題.*\.team\/config\.json/);
    assert.doesNotMatch(guide, /private-place/);
  }
  shared({ skills: ['x'] });
  fail(['route', 'implement'], /skills 要是物件/);
  shared({ skills: { coding: ['x'], implement: ['fine'] } });
  const { skipped, problems } = ok(['config', 'show']);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    skipped.map(({ key }: { key: string }) => key),
    ['skills.coding'],
  );
});

test('skill 的個人設定壞掉時，說明照樣印，用 config 就能修好', (t) => {
  const { ok, fail, write, profileFile } = setup(t);
  write(profileFile('skills.json'), 'SECRET');
  const message = fail(['implement', '--task', 'x', '--dry-run'], /config skills reset all/);
  assert.ok(message.includes(profileFile('skills.json')));
  assert.doesNotMatch(message + ok(['guide', 'implement']), /SECRET/);
  fail(['config', 'skills', 'add', 'implement', 'x'], /config skills reset all/);
  ok(['config', 'skills', 'reset', 'all']);
  assert.equal(ok(['implement', '--task', 'x', '--dry-run']).alias, 'opus');
});

test('說明不提公司和個人帳號，沒設 skill 也讀得懂，連結都有效', (t) => {
  const { ok } = setup(t);
  const files = readdirSync(stagesDir);
  for (const file of files) {
    const text = readFileSync(join(stagesDir, file), 'utf8');
    assert.doesNotMatch(text, /公司|個人(帳號|專案)/, file);
    const guide: string = ok(['guide', ...(file === 'README.md' ? [] : [file.slice(0, -3)])]);
    assert.doesNotMatch(guide, /這個階段的 skill/, file);
    for (const [, target] of guide.matchAll(/\]\((?!https?:|#)([^)#]+)[^)]*\)/g))
      assert.ok(isAbsolute(target!) && existsSync(target!), `${file} → ${target}`);
  }
  assert.ok(existsSync(join(dirname(stagesDir), 'SKILL.md')));
});

test('Codex 共用資料夾和專案自己的 skill 也找得到，同名時用帳號裡的', (t) => {
  const { ok, skills, install, write, git, home, project } = setup(t);
  git('init', '-q');
  const inProject = (folder: string, name: string) =>
    write(join(project, folder, 'skills', name, 'SKILL.md'), skillFile(name));
  install('shared-codex', '.agents');
  install('both');
  inProject('.claude', 'for-claude');
  inProject('.agents', 'for-codex');
  inProject('.claude', 'both');
  const names = ['shared-codex', 'for-claude', 'for-codex', 'both'];
  ok(['config', 'skills', 'add', 'review', ...names, '--shared']);

  const [account, repo] = [realpathSync(home), realpathSync(project)];
  const expected = [
    `${account}/.agents/skills/shared-codex/SKILL.md`,
    `${repo}/.claude/skills/for-claude/SKILL.md`,
    `${repo}/.agents/skills/for-codex/SKILL.md`,
    `${account}/.claude/skills/both/SKILL.md`,
  ];
  assert.deepEqual(
    skills().review!.map(({ path }) => path),
    expected,
  );
  const nested = join(project, 'packages/app');
  mkdirSync(nested, { recursive: true });
  assert.equal(listIn(ok(['guide', 'review'], nested)).length, 4, '在子目錄執行也一樣');
  assert.deepEqual(ok(['config', 'skills'], nested).skills, skills());
});

test('專案裡的 skill 連到專案外面就不算，連到專案裡面可以', (t) => {
  const { ok, skills, write, git, home, project } = setup(t);
  git('init', '-q');
  write(join(home, 'private/notes/SKILL.md'), skillFile('notes'));
  write(join(project, '.claude/skills/file/README.md'), '');
  symlinkSync(join(home, 'private/notes'), join(project, '.claude/skills/folder'));
  symlinkSync(join(home, 'private/notes/SKILL.md'), join(project, '.claude/skills/file/SKILL.md'));
  write(join(project, 'docs/inside/SKILL.md'), skillFile('inside'));
  symlinkSync('../../docs/inside', join(project, '.claude/skills/inside'));
  ok(['config', 'skills', 'add', 'review', 'folder', 'file', 'inside', '--shared']);
  assert.deepEqual(
    skills().review!.map(({ path }) => path),
    [null, null, join(realpathSync(project), 'docs/inside/SKILL.md')],
  );
});

test('Worker 拿得到專案的 skill，只另外開放專案以外的資料夾', (t) => {
  const sandbox = createSandbox(t);
  const { write } = createSettings(t);
  write(join(sandbox.home, '.agents/skills/shared-codex/SKILL.md'), skillFile('shared-codex'));
  write(join(sandbox.work, '.claude/skills/local/SKILL.md'), skillFile('local'));
  const call = (...args: string[]) => sandbox.call(args, 'brief');
  call('config', 'tools', 'claude');
  call('config', 'skills', 'add', 'implement', 'shared-codex', 'local');
  const { status, stderr } = call('implement', ...HEADLESS, '--task', 'demo');
  assert.equal(status, 0, stderr);
  assert.doesNotMatch(stderr, /沒有裝/);
  const { args, stdin } = sandbox.received().at(-1)!;
  assert.equal(listIn(stdin).length, 2);
  const opened = args.filter((_, index) => args[index - 1] === '--add-dir');
  const shared = join(realpathSync(sandbox.home), '.agents/skills/shared-codex');
  assert.deepEqual(opened, [repoSkills, shared]);
});
