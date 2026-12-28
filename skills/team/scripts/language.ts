import { z } from 'zod';
import { layeredSetting, type Paths } from './layered-setting.ts';

/** 會寫進 Worker 的指示，所以只收一行短字。 */
const language = z
  .string()
  .trim()
  .regex(/^[^\p{C}\p{Zl}\p{Zp}]{1,40}$/u, '語言寫成一行，最多 40 個字');
const setting = layeredSetting('language', language, 'auto');

export function configureLanguage(paths: Paths, value: string, project: boolean, dryRun: boolean) {
  const { effective, ...change } = setting.configure(paths, value, project, dryRun);
  return { ...change, effective: { language: effective.value, source: effective.source } };
}

export function languagePolicy(paths: Paths) {
  const { value, source } = setting.read(paths);
  return { language: value, source };
}

export function reportIn({ language }: ReturnType<typeof languagePolicy>) {
  return language === 'auto' ? '用任務簡報的語言回報。' : `以 ${language} 回報。`;
}
