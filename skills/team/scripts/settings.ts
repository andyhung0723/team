import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { locations } from '../../../src/executor/team-mode.ts';
import { limitation, roleOfKey, type Role, type Route } from './config.ts';
import { isStage, stages, type Stage } from './guide.ts';
import {
  aliasSchema,
  builtinModels,
  effortSchema,
  modelSchema,
  providers,
  type Model,
  type Provider,
} from './models.ts';
import { skillNameSchema, type ConfiguredSkill } from './skills.ts';

type Paths = ReturnType<typeof locations>;
type Entries = Record<string, unknown>;
/** 名稱前面加 ! 是拿掉前面幾層加的。 */
export type SkillEntries = Record<string, string[]>;
export type Scope = 'profile' | 'shared' | 'project';
interface Skipped {
  file: string;
  key: string;
  reason: string;
}

export interface Settings {
  tools: Provider[];
  toolsSource: string;
  models: Record<string, Model & { source: string }>;
  modelOf(alias: string): Model;
  /** 有人指定過的模型。自己設的用不了就丟出錯誤，專案共用的用不了就略過。 */
  configured(role: Role, complex: boolean): (Route & { source: string }) | undefined;
  /** 每一層加在一起。給 below 就只算到那一層之前。 */
  skillsFor(stage: Stage, below?: Scope): ConfiguredSkill[];
  skipped: Skipped[];
  skippedFor(roles: Role[]): Skipped[];
  /** 整份讀不到或放了不能放的欄位。查詢還能用，派工前要先修好。 */
  problems: string[];
  assertUsable(): void;
}

export const toolsFile = (paths: Paths) => join(dirname(paths.globalConfig), 'tools.json');
export const modelsFile = (paths: Paths) => join(dirname(paths.globalConfig), 'models.json');

export function projectRoot(cwd: string) {
  const start = resolve(cwd);
  let root = start;
  while (!existsSync(join(root, '.git')) && root !== dirname(root)) root = dirname(root);
  return existsSync(join(root, '.git')) ? root : start;
}

/** 在 git repo 裡就是 repo 根目錄的那一份，所以子資料夾、worktree 和 clone 都讀得到。 */
export const sharedConfigFile = (cwd: string) => join(projectRoot(cwd), '.team', 'config.json');

export type Kind = 'roles' | 'skills';
/** 個人的兩層各存一個檔案，專案共用的都在同一份裡。 */
export function layerFile(paths: Paths, scope: Scope, cwd: string, kind: Kind) {
  if (scope === 'shared') return sharedConfigFile(cwd);
  const config = scope === 'profile' ? paths.globalConfig : paths.projectConfig;
  return kind === 'roles' ? config : join(dirname(config), 'skills.json');
}

const isObject = (value: unknown): value is Entries =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 名稱來自別人的檔案，又會放進給模型看的訊息，所以奇怪的不照印。 */
const printable = (name: string) =>
  /^[\w.-]{1,40}$/.test(name) ? name : '（名稱含特殊字元或太長）';

/** 錯誤訊息不附原因，JSON 的解析錯誤會帶出檔案內容。 */
function readJson<T>(file: string, schema: z.ZodType<T>, remedy: string): T | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return schema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    throw Error(`設定檔讀不到或內容不對：${file}。${remedy}`);
  }
}

export const toolsSchema = z
  .array(z.enum(providers))
  .refine(
    (tools) => tools.includes('claude') || tools.includes('codex'),
    'claude 和 codex 至少要有一個，agy 只能讀，沒辦法實作',
  );
const modelsSchema = z.record(aliasSchema, modelSchema);
const entriesSchema = z.custom<Entries>(isObject);
const skillListSchema = z.array(
  z
    .string()
    .transform((entry) => entry.replace(/^!/, ''))
    .pipe(skillNameSchema),
);
const skillEntriesSchema = z.custom<SkillEntries>(
  (value) =>
    isObject(value) &&
    Object.values(value).every((list) => skillListSchema.safeParse(list).success),
);
const routeSchema = z.strictObject({ model: z.string(), effort: effortSchema });

/** 漏帶的話，照貼會清到另一個帳號的設定。 */
const withProfile = '，有指定 --profile 時要一併加上';
const readTools = (paths: Paths) =>
  readJson(toolsFile(paths), toolsSchema, '用 config tools reset 還原' + withProfile);
export const readModels = (paths: Paths) =>
  readJson(modelsFile(paths), modelsSchema, '用 config models reset all 還原' + withProfile) ?? {};

function assertAllowed(file: string, fields: string[], allowed: string[], parent = '') {
  const extra = fields.filter((field) => !allowed.includes(field));
  if (!extra.length) return;
  const names = extra.map((field) => parent + printable(field)).join('、');
  throw Error(`${file} 不能放 ${names}，這裡只能有 ${allowed.join('、')}。拿掉之後再派工`);
}

/**
 * 專案檔跟著 repo 走，clone 別人的 repo 就會讀到，所以只收角色的模型和 skill 的名稱。
 * 核准方式、會執行的指令和檔案路徑放在這裡會讓 repo 放寬你的權限，遇到就停。
 */
export function readShared(file: string): { roles: Entries; skills: SkillEntries } {
  const content = readJson(file, entriesSchema, '這份跟著專案走，修好或刪掉再派工') ?? {};
  assertAllowed(file, Object.keys(content), ['roles', 'skills']);
  const { roles = {}, skills = {} } = content;
  if (!isObject(roles)) throw Error(`${file} 的 roles 要是物件，修好再派工`);
  if (!isObject(skills)) throw Error(`${file} 的 skills 要是物件，修好再派工`);
  for (const [key, value] of Object.entries(roles)) {
    if (!isObject(value)) continue;
    assertAllowed(file, Object.keys(value), ['model', 'effort'], `roles.${printable(key)}.`);
  }
  for (const [key, value] of Object.entries(skills)) {
    if (!skillListSchema.safeParse(value).success)
      throw Error(
        `${file} 的 skills.${printable(key)} 只能是一串 skill 名稱，不能寫路徑。修好再派工`,
      );
  }
  return { roles, skills: skills as SkillEntries };
}

function readPersonal<T>(file: string, schema: z.ZodType<T>, reset: string, scope: Scope) {
  const command = reset + (scope === 'project' ? ' --project' : '');
  return readJson(file, schema, `自己修好，或用 ${command} 清掉這一層${withProfile}`);
}
export function readRoles(paths: Paths, scope: Scope, cwd: string): Entries {
  const file = layerFile(paths, scope, cwd, 'roles');
  if (scope === 'shared') return readShared(file).roles;
  return readPersonal(file, entriesSchema, 'config reset all', scope) ?? {};
}
export function readSkills(paths: Paths, scope: Scope, cwd: string): SkillEntries {
  const file = layerFile(paths, scope, cwd, 'skills');
  if (scope === 'shared') return readShared(file).skills;
  return readPersonal(file, skillEntriesSchema, 'config skills reset all', scope) ?? {};
}

/** changes 是還沒寫進檔案的內容，用來預覽改了之後會怎樣。 */
export function loadSettings(
  paths: Paths,
  cwd: string,
  changes: {
    tools?: Provider[] | null;
    models?: Record<string, Model>;
    skills?: { scope: Scope; entries: SkillEntries };
  } = {},
): Settings {
  const problems: string[] = [];
  function attempt<T>(read: () => T, fallback: T): T {
    try {
      return read();
    } catch (error) {
      problems.push((error as Error).message);
      return fallback;
    }
  }

  const chosenTools =
    changes.tools === undefined ? attempt(() => readTools(paths), undefined) : changes.tools;
  const tools = chosenTools ?? [...providers];
  const customModels = changes.models ?? attempt(() => readModels(paths), {});
  const withSource = (models: Record<string, Model>, source: string) =>
    Object.entries(models).map(([alias, model]) => [alias, { ...model, source }] as const);
  const models = Object.fromEntries([
    ...withSource(builtinModels, 'default'),
    ...withSource(customModels, 'profile'),
  ]);
  // 共用檔兩種設定在同一份，只讀一次，壞掉時才不會報兩次。
  const shared = attempt(() => readShared(sharedConfigFile(cwd)), { roles: {}, skills: {} });
  const layers = (['project', 'shared', 'profile'] as const).map((source) => ({
    source,
    file: layerFile(paths, source, cwd, 'roles'),
    entries: source === 'shared' ? shared.roles : attempt(() => readRoles(paths, source, cwd), {}),
  }));
  const skillLayers = (['profile', 'shared', 'project'] as const).map((source) => {
    const file = layerFile(paths, source, cwd, 'skills');
    if (changes.skills?.scope === source) return { source, file, entries: changes.skills.entries };
    const entries =
      source === 'shared' ? shared.skills : attempt(() => readSkills(paths, source, cwd), {});
    return { source, file, entries };
  });

  function skillsFor(stage: Stage, below?: Scope): ConfiguredSkill[] {
    const sources = new Map<string, string>();
    for (const { source, entries } of skillLayers) {
      if (source === below) break;
      for (const entry of Object.hasOwn(entries, stage) ? entries[stage]! : []) {
        if (entry.startsWith('!')) sources.delete(entry.slice(1));
        else if (!sources.has(entry)) sources.set(entry, source);
      }
    }
    return [...sources].map(([name, source]) => ({ name, source }));
  }

  function modelOf(alias: string): Model {
    if (Object.hasOwn(models, alias)) return models[alias]!;
    throw Error(`不認得別名 ${printable(alias)}，可用的有 ${Object.keys(models).join('、')}`);
  }

  function inspect(key: string, value: unknown): { route: Route } | { reason: string } {
    const role = roleOfKey(key);
    if (!role) return { reason: '沒有這個角色' };
    const { success, data: route } = routeSchema.safeParse(value);
    if (!success)
      return { reason: `要有 model 和 effort，effort 可選 ${effortSchema.options.join('、')}` };
    if (!Object.hasOwn(models, route.model))
      return { reason: `不認得別名 ${printable(route.model)}` };
    const { provider } = modelOf(route.model);
    if (!tools.includes(provider))
      return { reason: `這個 profile 的工具沒有 ${provider}，要用就先以 config tools 加上` };
    const reason = limitation(role, provider);
    return reason ? { reason } : { route };
  }

  function configured(role: Role, complex: boolean) {
    for (const { source, file, entries } of layers) {
      for (const key of complex ? [role + '.complex', role] : [role]) {
        if (!Object.hasOwn(entries, key)) continue;
        const result = inspect(key, entries[key]);
        if ('route' in result) return { ...result.route, source };
        if (source === 'shared') continue;
        const flags =
          (key === role ? '' : ' --complex') + (source === 'project' ? ' --project' : '');
        throw Error(
          `${key} 的設定用不了：${result.reason}（${file}）。用 config set ${role} 模型 effort${flags} 改掉，或用 config reset ${role}${flags} 還原`,
        );
      }
    }
  }

  const skipped = layers.flatMap(({ source, file, entries }) =>
    Object.entries(entries).flatMap(([key, value]) => {
      const result = inspect(key, value);
      const reported = source !== 'shared' && roleOfKey(key);
      if ('route' in result || reported) return [];
      return [{ file, key: printable(key), reason: result.reason }];
    }),
  );

  const unknownStages = skillLayers.flatMap(({ file, entries }) =>
    Object.keys(entries)
      .filter((key) => !isStage(key))
      .map((key) => ({
        file,
        key: `skills.${printable(key)}`,
        reason: `沒有這個階段，可用的有 ${stages.join('、')}`,
      })),
  );

  return {
    tools,
    toolsSource: chosenTools ? 'profile' : 'default',
    models,
    modelOf,
    configured,
    skillsFor,
    skipped: [...skipped, ...unknownStages],
    skippedFor: (roles) =>
      skipped.filter(({ key }) => roles.some((role) => role === roleOfKey(key))),
    problems,
    assertUsable() {
      if (problems.length) throw Error(problems.join('\n'));
    },
  };
}
