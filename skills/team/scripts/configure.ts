import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { z } from 'zod';
import type { Account } from '../../../src/executor/accounts.ts';
import type { locations } from '../../../src/executor/team-mode.ts';
import { shellQuote } from '../../../src/workspace/shell-quote.ts';
import {
  check,
  configKey,
  limitation,
  parseOverride,
  roleOf,
  roles,
  save,
  select,
  type Role,
} from './config.ts';
import { stageNamed, stages } from './guide.ts';
import { aliasSchema, modelSchema, providers, type Model, type Provider } from './models.ts';
import {
  layerFile,
  loadSettings,
  modelsFile,
  projectRoot,
  readModels,
  readRoles,
  readShared,
  readSkills,
  toolsFile,
  toolsSchema,
  type Kind,
  type Scope,
  type Settings,
  type SkillEntries,
} from './settings.ts';
import { locateSkills, missingNames, skillNameSchema } from './skills.ts';

type Paths = ReturnType<typeof locations>;

function attempt(role: Role, complex: boolean, settings: Settings) {
  try {
    return select(role, complex, settings);
  } catch (error) {
    return { error: (error as Error).message };
  }
}

export function showRoles(settings: Settings) {
  return Object.fromEntries(
    roles.map((role) => [
      role,
      { normal: attempt(role, false, settings), complex: attempt(role, true, settings) },
    ]),
  );
}

function unusableRoles(settings: Settings) {
  return Object.entries(showRoles(settings)).flatMap(([role, { normal, complex }]) => {
    const failed = [normal, complex].find((shown) => 'error' in shown);
    return failed ? [{ role, reason: failed.error }] : [];
  });
}

const store = (file: string, value: unknown) =>
  value === undefined ? rmSync(file, { force: true }) : save(dirname(file), basename(file), value);

export function configureTools(paths: Paths, cwd: string, names: string[], dryRun: boolean) {
  const file = toolsFile(paths);
  const describe = (settings: Settings) => ({
    tools: settings.tools,
    source: settings.toolsSource,
    unusable: unusableRoles(settings),
  });
  if (!names.length) return { file, ...describe(loadSettings(paths, cwd)) };
  const reset = names.length === 1 && names[0] === 'reset';
  if (names.includes('hc') || names.includes('herdr'))
    throw Error('Herdr 固定要有，不用列。只列 ' + providers.join('、'));
  const unknown = names.find((name) => !providers.some((provider) => provider === name));
  if (unknown !== undefined && !reset)
    throw Error(`不認得 ${unknown}。config tools 後面列你有的工具：${providers.join('、')}`);
  const tools = reset ? null : check(toolsSchema, [...new Set(names)]);
  const preview = loadSettings(paths, cwd, { tools });
  if (!dryRun) store(file, tools ?? undefined);
  return { file, dryRun, ...describe(preview) };
}

export function configureModels(paths: Paths, cwd: string, args: string[], dryRun: boolean) {
  const file = modelsFile(paths);
  const [action, alias, provider, id] = args;
  if (!action) return { file, models: loadSettings(paths, cwd).models };
  const usage = 'config models [set ALIAS claude|codex|agy MODEL_ID | reset ALIAS|all]';
  let models: Record<string, Model>;
  if (action === 'set' && args.length === 4) {
    const model = check(modelSchema, { provider, id });
    models = { ...readModels(paths), [check(aliasSchema, alias)]: model };
  } else if (action === 'reset' && args.length === 2) {
    models = alias === 'all' ? {} : { ...readModels(paths) };
    if (alias !== 'all' && !Object.hasOwn(models, alias!))
      throw Error(`${alias} 沒有自己設過，不用還原`);
    delete models[alias!];
  } else throw Error(usage);
  const settings = loadSettings(paths, cwd, { models });
  if (!dryRun) store(file, Object.keys(models).length ? models : undefined);
  return { file, dryRun, models: settings.models, unusable: unusableRoles(settings) };
}

/** 跟著 repo 走的檔案，權限照一般檔案。連結可能指到專案外面，不寫。 */
function saveShared(file: string, kind: Kind, entries: Record<string, unknown>, repair: boolean) {
  const directory = dirname(file);
  for (const path of [directory, file]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error(`${path} 是連結，可能指到專案外面，沒有寫入`);
  }
  const content = Object.entries({ ...currentShared(file, repair), [kind]: entries });
  const kept = content.filter(([, value]) => Object.keys(value).length);
  if (!kept.length) return rmSync(file, { force: true });
  mkdirSync(directory, { recursive: true });
  const temporary = join(directory, `config.json.${process.pid}.tmp`);
  writeFileSync(temporary, JSON.stringify(Object.fromEntries(kept), null, 2) + '\n', {
    flag: 'wx',
  });
  renameSync(temporary, file);
}

/** 另一種設定要留著。只有「全部重設」可以蓋掉讀不懂的檔案，不然沒有指令修得好它。 */
function currentShared(file: string, repair: boolean) {
  if (repair && !isReadable(file)) return { roles: {}, skills: {} };
  return readShared(file);
}
function isReadable(file: string) {
  try {
    readShared(file);
    return true;
  } catch {
    return false;
  }
}
/** 要在寫入之前叫，寫完就看不出來了。 */
function resetNotes(file: string, scope: Scope) {
  if (scope !== 'shared') return [];
  return isReadable(file)
    ? [NOT_COMMITTED]
    : [NOT_COMMITTED, '原本的內容讀不懂，所以整份清掉，包含模型和 skill'];
}
const NOT_COMMITTED = '檔案寫好了，還沒 commit';

function sharedNotes(alias: string, settings: Settings) {
  const { provider, source } = settings.models[alias]!;
  return [
    NOT_COMMITTED,
    ...(source === 'default'
      ? []
      : [`${alias} 是你自己設的別名，別人沒設或設成別的模型，結果會不一樣`]),
    ...(settings.tools.includes(provider)
      ? []
      : [`這個 profile 的工具沒有 ${provider}，你自己會略過這一條`]),
  ];
}

interface RoleChange {
  action: string;
  target?: string;
  model?: string;
  effort?: string;
  complex: boolean;
  scope: Scope;
  dryRun: boolean;
}

export function configureRole(
  paths: Paths,
  cwd: string,
  { action, target, model, effort, complex, scope, dryRun }: RoleChange,
) {
  const file = layerFile(paths, scope, cwd, 'roles');
  const write = (entries: Record<string, unknown>, repair = false) => {
    if (dryRun) return;
    if (scope === 'shared') saveShared(file, 'roles', entries, repair);
    else save(dirname(file), basename(file), entries);
  };
  if (action === 'reset' && target === 'all') {
    const notes = resetNotes(file, scope);
    write({}, true);
    return { file, key: 'all', override: null, notes };
  }
  const role = roleOf(target);
  const key = configKey(role, complex);
  const entries = { ...readRoles(paths, scope, cwd) };
  let notes: string[] | undefined;
  if (action === 'reset') delete entries[key];
  else {
    if (model === undefined || effort === undefined)
      throw Error('config set ROLE MODEL EFFORT [--complex] [--project | --shared]');
    const settings = loadSettings(paths, cwd);
    const { provider } = settings.modelOf(model);
    const problem = limitation(role, provider);
    if (problem) throw Error(problem);
    // 共用的檔案是給大家的，你沒有的工具別人可能有。
    if (scope !== 'shared' && !settings.tools.includes(provider))
      throw Error(`這個 profile 的工具沒有 ${provider}，先用 config tools 加上`);
    entries[key] = { model, ...parseOverride(undefined, effort) };
    if (scope === 'shared') notes = sharedNotes(model, settings);
  }
  write(entries);
  return { file, key, override: entries[key] ?? null, notes };
}

const SKILLS_USAGE =
  'config skills [add|remove STAGE NAME… | reset STAGE|all] [--project | --shared]';

/** 拿掉的是前面幾層加的，就記成 !名稱，不然下次讀又會出現。 */
function changedList(
  action: string,
  current: string[],
  names: string[],
  inherited: string[],
): string[] {
  const others = current.filter((entry) => !names.includes(entry.replace(/^!/, '')));
  if (action === 'add') return [...others, ...names];
  return [...others, ...names.filter((name) => inherited.includes(name)).map((name) => '!' + name)];
}

export function configureSkills(
  paths: Paths,
  cwd: string,
  account: Account,
  args: string[],
  { scope, dryRun }: { scope: Scope; dryRun: boolean },
) {
  const [action, target, ...rest] = args;
  const show = (settings: Settings, only = [...stages]) =>
    Object.fromEntries(
      only
        .map(
          (stage) =>
            [stage, locateSkills(settings.skillsFor(stage), account, projectRoot(cwd))] as const,
        )
        .filter(([, skills]) => skills.length),
    );
  if (!action) return { skills: show(loadSettings(paths, cwd)) };
  const file = layerFile(paths, scope, cwd, 'skills');
  const commit = scope === 'shared' ? [NOT_COMMITTED] : [];
  function write(entries: SkillEntries, repair = false) {
    if (dryRun) return;
    if (scope === 'shared') saveShared(file, 'skills', entries, repair);
    else store(file, Object.keys(entries).length ? entries : undefined);
  }
  if (action === 'reset' && target === 'all' && !rest.length) {
    const notes = resetNotes(file, scope);
    write({}, true);
    const settings = loadSettings(paths, cwd, { skills: { scope, entries: {} } });
    return { file, dryRun, skills: show(settings), notes };
  }
  if (!['add', 'remove', 'reset'].includes(action) || (action === 'reset') === rest.length > 0)
    throw Error(SKILLS_USAGE);
  const stage = stageNamed(target);
  const names = [...new Set(rest.map((name) => check(skillNameSchema, name)))];
  const { [stage]: current = [], ...entries } = readSkills(paths, scope, cwd);
  if (action !== 'reset') {
    const inherited = loadSettings(paths, cwd)
      .skillsFor(stage, scope)
      .map(({ name }) => name);
    const absent = names.find((name) => !current.includes(name) && !inherited.includes(name));
    if (action === 'remove' && absent)
      throw Error(`${stage} 在這一層沒有 ${absent}。用 config skills 看是哪一層加的`);
    const list = changedList(action, current, names, inherited);
    if (list.length) entries[stage] = list;
  }
  write(entries);
  const skills = show(loadSettings(paths, cwd, { skills: { scope, entries } }), [stage]);
  const missing = missingNames(skills[stage] ?? []).filter((name) => names.includes(name));
  const notes = missing.length
    ? [...commit, `這個 profile 沒有裝 ${missing.join('、')}，裝好之前會略過`]
    : commit;
  return { file, dryRun, skills, notes };
}

/** 可以直接貼的一行，或還缺什麼。profile 是使用者自己指定的才要帶。 */
export function suggestFix(
  script: string,
  installed: Partial<Record<string, string>>,
  missing: string[],
  profile?: string,
) {
  if (!missing.length) return;
  if (missing.includes('hc')) return '先安裝 Herdr，確認 hc 在 PATH 裡，再跑一次 doctor';
  const present = providers.filter((name) => installed[name]);
  if (!toolsSchema.safeParse(present).success)
    return '先安裝並登入 Claude Code 或 Codex，再跑一次 doctor';
  const flag = profile && profile !== 'auto' ? ` --profile ${profile}` : '';
  return `node ${shellQuote(script)} config tools ${present.join(' ')}${flag}`;
}
