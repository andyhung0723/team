import { homedir } from 'node:os';

import { accountOf } from './accounts.ts';
import type { RunSpec } from './run-spec.ts';

const PROFILE_OVERRIDES =
  /^(?:ANTHROPIC_|OPENAI_|CODEX_API_KEY$|CLAUDE_CODE_(?:OAUTH_TOKEN|USE_|SUBAGENT_MODEL$))/;
const PARENT_SESSION_KEYS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_PARENT_SESSION_ID',
];

export function environmentForRun(
  spec: RunSpec,
  inherited: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...inherited, PATH: spec.path };
  if (!spec.team) return environment;

  for (const key of Object.keys(environment)) {
    if (PROFILE_OVERRIDES.test(key) || PARENT_SESSION_KEYS.includes(key)) delete environment[key];
  }

  const account = accountOf(spec.team.profile, home);
  return {
    ...environment,
    CLAUDE_CONFIG_DIR: account.claude,
    CODEX_HOME: account.codex,
    CLAUDE_CODE_NO_FLICKER: '1',
    TEAM_WORKER: '1',
  };
}

export function teamWorkerNotes(spec: RunSpec): string {
  return spec.team
    ? '\n- 你是 team Worker。只完成本次交付的工作，不啟動其他 agent 或模型 CLI，不呼叫 team 工作流或 Skill。需要擴大範圍或委派時回報 Commander。'
    : '';
}
