import { accessSync, constants } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

const PACKAGE_BINARIES = join('node_modules', '.bin');

/**
 * 給 agent 與安裝指令用的 PATH。pnpm start 會把控制面自己的 node_modules/.bin 排在最前面，
 * 留著的話，專案沒宣告的工具（例如 tsc）也叫得到，缺了什麼要到合併之後才會發現。
 */
export function pathForProjects(path: string = process.env.PATH ?? ''): string {
  return path
    .split(delimiter)
    .filter((directory) => !directory.endsWith(PACKAGE_BINARIES))
    .join(delimiter);
}

/**
 * 在 PATH 裡找出指令的絕對路徑。PATH 裡的相對路徑以呼叫當下的目錄解析。
 * hc 終端機的 PATH 和控制面不同，所以啟動前先在控制面這邊解析好，之後一律用絕對路徑。
 */
export function findExecutable(name: string, path: string = process.env.PATH ?? ''): string {
  for (const directory of path.split(delimiter)) {
    if (directory === '') continue;

    const candidate = resolve(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  throw new Error(`在 PATH 裡找不到 ${name}`);
}

/** 這幾個指令裡，這台機器上有裝的那些。沒裝的不列，用到的時候才會回報找不到。 */
export function findInstalled<Name extends string>(
  names: readonly Name[],
  path?: string,
): Partial<Record<Name, string>> {
  const found: Partial<Record<Name, string>> = {};
  for (const name of names) {
    try {
      found[name] = findExecutable(name, path);
    } catch {
      continue;
    }
  }
  return found;
}
