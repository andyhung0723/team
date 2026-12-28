import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { z } from 'zod';
import type { Account } from '../../../src/executor/accounts.ts';
import { skillsDir } from './guide.ts';

export const skillNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'skill 只寫名稱，用小寫英數和連字號，不能寫路徑');

export interface ConfiguredSkill {
  name: string;
  source: string;
}
export interface LocatedSkill extends ConfiguredSkill {
  /** 沒裝就是 null。 */
  path: string | null;
  /** Worker 不載入外掛，只有主對話用得到。 */
  plugin: boolean;
}

/** 別的工具寫的檔案，讀不懂就當作沒有，不擋流程。 */
function readForeign<T>(file: string, schema: z.ZodType<T>): T | undefined {
  try {
    return schema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}
const claudeSettings = z.object({ enabledPlugins: z.record(z.string(), z.unknown()) });
const claudeInstalls = z.object({
  plugins: z.record(z.string(), z.array(z.object({ scope: z.string(), installPath: z.string() }))),
});
const pluginManifest = z.object({ skills: z.union([z.string(), z.array(z.string())]) });

/** 移除外掛後快取還會留著，所以看設定裡開著哪些，不看資料夾。 */
function claudePlugins(home: string) {
  const enabled = readForeign(join(home, 'settings.json'), claudeSettings)?.enabledPlugins ?? {};
  const installed =
    readForeign(join(home, 'plugins/installed_plugins.json'), claudeInstalls)?.plugins ?? {};
  return Object.keys(enabled).flatMap((id) => {
    if (enabled[id] !== true || !Object.hasOwn(installed, id)) return [];
    const installs = installed[id]!;
    const { installPath } = installs.find(({ scope }) => scope === 'user') ?? installs[0] ?? {};
    return installPath ? [installPath] : [];
  });
}

function codexPlugins(home: string) {
  const config = join(home, 'config.toml');
  if (!existsSync(config)) return [];
  const sections = readFileSync(config, 'utf8').split(/^(?=[ \t]*\[)/m);
  return sections.flatMap((section) => {
    const [, plugin, market] = /^[ \t]*\[plugins\."([\w-]+)@([\w-]+)"\]/.exec(section) ?? [];
    if (!plugin || !market || !/^[ \t]*enabled[ \t]*=[ \t]*true\b/m.test(section)) return [];
    const cache = join(home, 'plugins/cache', market, plugin);
    return existsSync(cache) ? readdirSync(cache).map((version) => join(cache, version)) : [];
  });
}

/** 外掛的 skill 放在 skills/，manifest 還可以另外加資料夾，或直接指到某一個 skill。 */
function skillInPlugin(root: string, name: string) {
  const extra = readForeign(join(root, '.claude-plugin/plugin.json'), pluginManifest)?.skills ?? [];
  const folders = ['skills', ...[extra].flat()].map((folder) => join(root, folder));
  return folders
    .flatMap((folder) => [
      join(folder, name, 'SKILL.md'),
      ...(basename(folder) === name ? [join(folder, 'SKILL.md')] : []),
    ])
    .find((file) => existsSync(file));
}

/** 專案的內容可能是別人寫的，不能用連結把專案以外的資料夾開放給 Worker。 */
const staysInside = (project: string, file: string) =>
  realpathSync(file).startsWith(realpathSync(project) + sep);

function locate(name: string, { claude, codex }: Account, project: string) {
  const skillIn = (root: string) => join(root, 'skills', name, 'SKILL.md');
  const file =
    [claude, codex, join(homedir(), '.agents')].map(skillIn).find((path) => existsSync(path)) ??
    [join(project, '.claude'), join(project, '.agents')]
      .map(skillIn)
      .find((path) => existsSync(path) && staysInside(project, path));
  // 帳號裡常常是連結，開放給 Worker 的要是真正的位置。
  if (file) return { path: join(realpathSync(dirname(file)), 'SKILL.md'), plugin: false };
  const path = [...claudePlugins(claude), ...codexPlugins(codex)]
    .map((root) => skillInPlugin(root, name))
    .find((file) => file !== undefined);
  return { path: path ?? null, plugin: path !== undefined };
}

/**
 * 先找這個 profile 的帳號，再找所有 Codex 帳號共用的 ~/.agents，最後找專案自己的。
 * 只裝在別的 profile 不算。
 */
export const locateSkills = (
  skills: ConfiguredSkill[],
  account: Account,
  project: string,
): LocatedSkill[] => skills.map((skill) => ({ ...skill, ...locate(skill.name, account, project) }));

const MAX_DESCRIPTION = 300;

function descriptionOf(file: string) {
  const text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
  const [, first = '', rest = ''] =
    /^description:[ \t]*(.*)((?:\n(?:[ \t].*)?)*)/m.exec(frontmatter) ?? [];
  const description = [first.replace(/^[|>][+-]?$/, ''), ...rest.split('\n')]
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/^(["'])(.*)\1$/, '$2');
  return description.length > MAX_DESCRIPTION
    ? description.slice(0, MAX_DESCRIPTION) + '…'
    : description;
}

export const missingNames = (skills: LocatedSkill[]) =>
  skills.filter(({ path }) => !path).map(({ name }) => name);
export const pluginNames = (skills: LocatedSkill[]) =>
  skills.filter(({ plugin }) => plugin).map(({ name }) => name);

const listed = (skills: LocatedSkill[]) =>
  skills.flatMap(({ name, path, plugin }) =>
    path
      ? [`- [${name}](${path})${plugin ? '（外掛，Worker 讀不到）' : ''}：${descriptionOf(path)}`]
      : [],
  );

const HEADING =
  '## 這個階段的 skill\n\n看說明判斷這次用不用得到，用得到就先讀完那份 SKILL.md 再動手。';

/** 接在說明後面給主對話看的清單，一個都沒設就不印。 */
export function skillSection(skills: LocatedSkill[]) {
  if (!skills.length) return;
  const missing = missingNames(skills);
  return [
    HEADING,
    ...(listed(skills).length ? [listed(skills).join('\n')] : []),
    ...(missing.length
      ? [`這個 profile 沒有裝 ${missing.join('、')}。跟使用者提醒一次，然後繼續，不用停下來等。`]
      : []),
  ].join('\n\n');
}

/** Worker 拿到同一份清單，只是不帶沒裝的和外掛裡的。 */
export function workerSkills(skills: LocatedSkill[]) {
  const readable = skills.filter(({ path, plugin }) => path && !plugin);
  return {
    section: readable.length
      ? `${HEADING}直接讀檔案，不用 Skill 工具。這些資料夾只能讀，不能改。\n\n${listed(readable).join('\n')}`
      : undefined,
    folders: readable
      .map(({ path }) => dirname(path!))
      .filter((folder) => !folder.startsWith(skillsDir + '/')),
  };
}
