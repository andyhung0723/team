import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/** 比對資料夾之前先換成真正的位置，還不存在的照原本的路徑。 */
export function canonical(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}
