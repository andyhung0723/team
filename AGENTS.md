# Team

- 若是 Team Worker（TEAM_WORKER=1 或收到 Worker 簡報），只完成指定階段，不再派工。遇到範圍或權限問題時回報主對話。
- 主對話依 `skills/team/SKILL.md` 決定流程，以 route 預覽分工，單步工作由主對話完成。所有委派都經過 Team 和 hc，不使用原生 subagent 或直接啟動其他模型。
- `src/executor` 是獨立的執行層，不可依賴 `skills/`。其他專案會直接引用它，改動匯出的型別或行為時要一併考慮。
- 改完執行 `pnpm typecheck`、`pnpm test` 與 `pnpm exec prettier --check .`。動到 `integrations/team-monitor` 再跑它的 README「驗證」列的測試。測試用假的 CLI，不會花模型額度。
- 改流程步驟或內建模型時，`skills/team/stages/README.md`、`README.md`（英文）和 `README.zh-TW.md` 的對應內容要一起改，漏了測試會失敗。
- `skills/team/SKILL.md` 每次都會整份讀進去，只留每次都要用的。派工、從頭跑到尾和設定的規則寫在 `skills/team/references/`，同一條規則只寫一個地方。
- 使用者會感覺到的改變記進 `CHANGELOG.md`。安裝時多寫了 repo 以外的地方，兩份 README 的「解除安裝」也要補。
- 這個 repo 是給任何人用的。某家公司、某個人或某個技術棧專用的東西不放進來，差異做成設定。
- 測試樣本不可含真實的 session ID、帳號、公司名稱或本機路徑。
