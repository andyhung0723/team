import type { Role } from './config.ts';

const investigations = ['explore', 'search', 'research', 'debug'];

export function isInvestigation(role: string) {
  return investigations.includes(role);
}

export function assignments(role: Role, complex: boolean): { role: Role; scope?: string }[] {
  if (complex && role === 'explore')
    return [
      { role: 'explore', scope: '聚焦主要入口、架構邊界及執行流程。' },
      { role: 'search', scope: '聚焦套件依賴、專案配置、測試入口與外部整合清單。' },
    ];
  if (complex && role === 'search')
    return [
      { role, scope: '只盤點定義、宣告、註冊與設定來源。' },
      { role, scope: '只盤點呼叫端、使用位置和測試案例。' },
    ];
  return [{ role }];
}
