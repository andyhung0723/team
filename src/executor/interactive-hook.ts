import { readFileSync } from 'node:fs';
import { RunDirectory } from './run-directory.ts';
import { handleInteractiveHook } from './interactive-claude.ts';

const path = process.argv[2];
if (!path || process.env.TEAM_WORKER !== '1') throw Error('缺少互動式 Worker 執行環境');
const output = handleInteractiveHook(new RunDirectory(path), JSON.parse(readFileSync(0, 'utf8')));
if (output) console.log(JSON.stringify(output));
