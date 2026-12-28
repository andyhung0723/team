import { lstatSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { locations } from '../../../src/executor/team-mode.ts';
import { check, save } from './config.ts';

export type Paths = ReturnType<typeof locations>;

/** 依序看單次、專案、profile、預設的單一設定，每層各存一個檔案。name 同時是檔名與 config 指令名稱。 */
export function layeredSetting<S extends z.ZodType<string>>(
  name: string,
  schema: S,
  fallback: z.infer<S>,
) {
  type Effective = { value: z.infer<S>; source: string };
  const fileOf = (paths: Paths, project: boolean) =>
    join(project ? paths.project : dirname(paths.globalConfig), name + '.json');

  function readLayer(paths: Paths, project: boolean): Effective | undefined {
    const file = fileOf(paths, project);
    try {
      // 失效的符號連結也算有設定，不能當成不存在而退回下一層。
      if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
      const value = schema.parse(JSON.parse(readFileSync(file, 'utf8')));
      return { value, source: project ? 'project' : 'profile' };
    } catch {
      // 不附上原始錯誤，JSON 的解析錯誤會帶出檔案內容。
      const values =
        schema instanceof z.ZodEnum
          ? ' ' + schema.options.map((option) => JSON.stringify(option)).join('、') + ' 其中之一'
          : '';
      const reset = `config ${name} reset${project ? ' --project' : ''}`;
      throw Error(
        `設定檔無法讀取或內容不合法：${file}。內容要是 JSON 字串${values}。可用 ${reset} 重設這一層，有指定 --profile 時要一併加上。`,
      );
    }
  }

  function read(paths: Paths, override?: string): Effective {
    if (override !== undefined) return { value: schema.parse(override), source: 'task' };
    return (
      readLayer(paths, true) ?? readLayer(paths, false) ?? { value: fallback, source: 'default' }
    );
  }

  /** 先確認改完之後的有效設定讀得到，成功才動檔案。要改的那一層不讀，損壞時才能修復。 */
  function configure(paths: Paths, requested: string, project: boolean, dryRun: boolean) {
    const file = fileOf(paths, project);
    const value = requested === 'reset' ? undefined : check(schema, requested);
    // 專案層優先：改 profile 時一定會讀到專案層，移除專案層後才會用到 profile。
    if (!project || value === undefined) readLayer(paths, !project);
    if (dryRun) return { file, requested, dryRun, effective: read(paths) };
    if (value === undefined) rmSync(file, { force: true });
    else save(dirname(file), name + '.json', value);
    // 兩層可能是指向同一個檔案的連結，重新讀取才是實際的值。
    return { file, requested, dryRun, effective: read(paths) };
  }

  return { read, configure };
}
