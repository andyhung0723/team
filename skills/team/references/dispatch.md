# 派工

派工或接續派出去的工作之前讀。指令都是 SKILL.md「入口」那支 team.ts 後面的參數，範例的路徑換成實際的位置。

## 派之前

- 只有 route 需要派工時才查 doctor 與 config show。doctor 只檢查本機指令與路徑，缺少本階段工具才停止。缺工具時把 fix 那一行給使用者看，由使用者決定要裝還是改設定，別自行改 config tools、換模型或切換模式。
- 先確認工具與環境。需要監聽連接埠時傳 --requires port，並在簡報說明具體指令，允許透過 CLI 詢問。需要網路時傳 --requires network。CLI 會阻擋已知受限的 Headless Codex 派工，不會提高權限。其他環境仍需實測。
- 每次呼叫只跑一個階段。複雜 explore、search 的 stage 內含 parallel。只呼叫該階段一次，帶 --complex，CLI 會平行派工。整合每份回報，標出衝突與未覆蓋區域。不要再逐一啟動 parallel 成員。
- 「這一次」只在派工加 --model astra 或 --effort high，不持久化。有哪些別名和優先序看 [settings.md](settings.md)。
- 只想預覽時用 review --task preview --dry-run 等，無需 stdin。
- Worker 預設在目前目錄讀寫。

## 簡報

派工時 Team 會自動帶入那個階段的說明和同一份 skill 清單，連結換成完整路徑，標題有「主對話」的段落不帶。Worker 不載入外掛，stderr 說哪個外掛的 skill 讀不到，就把用得到的內容寫進簡報。簡報只寫這次的材料，不要再貼一次說明：

```bash
node "<Team 的 skill 資料夾>/scripts/team.ts" review --task export-csv-review <<'TEAM_BRIEF'
審 commit a1b2c3d，從 main 的 9f8e7d6 分出來。規格變更在 openspec/changes/export-csv/。
改過的測試：test/export.test.ts，因為欄位順序改了。
TEAM_BRIEF
```

- 使用帶引號的 heredoc，分隔詞不得出現在內容中。
- 每次派工都要把需求、已確認決策、檔案範圍、允許的測試、驗收標準和相關上階段回報整理成簡報，排除敏感資料。
- 材料寫路徑，讓 Worker 自己讀完整的檔案，不要只給摘要。太長的簡報會改成檔案，請 Worker 先讀完。
- 初次 review 用新的獨立 session，提供本輪 diff 範圍、未追蹤的新檔、原始需求與測試結果。若有 security 階段就檢查同一份變更。
- 複審提供原需求、修正前後差異、未追蹤檔案及實測證據。修訂與複審可沿用同角色的脈絡。
- 討論時把問題帶回主對話，回答後沿用相同 task 和旗標。切換模型帶上討論摘要與 --fresh。resumable 為 false 時下輪需重送脈絡。

## 等結果

- 使用背景執行並等候結果，避免 shell timeout 造成重複派工。CLI stderr 顯示 hc attach 指令，stdout 是 JSON。派出去後先看一次 stderr，有要使用者處理的事就馬上轉告，再等結果。
- 用 `status --task ID` 查最後階段，執行中別重派。running 時等待原 Worker，不重派。status 有 interrupted: true 代表派工的程式斷掉了，用 `continue --task ID` 接回原本那一次，一樣用背景執行，不要刪 active 或重派。

## 核准和信任

- 需要使用者核准時，由使用者在 Herdr 子終端機操作。不要替使用者送出按鍵。若遭明確拒絕或系統不允許提權，回報未驗證及原因。等待原回合，不因等待而重派或自己跳過測試。
- 還沒信任資料夾時，Worker 會停在信任畫面，stderr 會寫是哪個資料夾和哪個終端機。請使用者到 Herdr 選信任，不要代按或重派，選完會自動繼續。Claude 連 skill 所在的 repo 也要信任，把 stderr 印的指令一起給使用者，做過一次以後就不會再問。Claude 和 Codex 信任過主專案，它的 worktree 就都算。AGY 每個新的資料夾和 worktree 都要信任一次。
- 互動模式的可寫 Claude 與可寫 Codex，approval 預設 auto：Claude 用 auto mode，Codex 由審核 agent 判斷。manual 改回由使用者逐次核准。唯讀的 Codex 固定由使用者核准，因為離開沙盒等於離開唯讀，不受設定與 --approval 影響，approvalSource 顯示 role。單次 --approval 優先於專案和 Profile 設定。
- 使用者設定 manual 時，不得自行用 --approval auto 蓋過。使用者要求某件任務用 manual 時，該任務後續每個階段與修正都要帶 --approval manual，因為它只對單次派工有效。
- 可寫的 Claude 執行推送、發佈、部署、雲端工具、資料庫用戶端，或 git reset --hard、git clean、git restore 這類會丟掉修改的指令時仍會問使用者，但規則只比對指令文字，可能漏掉。Codex 只靠簡報與啟動訊息寫明授權上限，實際以角色與簡報為準，不是強制保證。auto mode 不可用時的行為未確認，可寫的 Claude 啟動失敗時告知使用者可改用 --approval manual，不要自行重派。

## 各家 CLI 能做什麼

- runtime 預設 auto，現有支援的 Claude、Codex、AGY 角色使用 interactive。solo 仍禁止任何派工。單次 --runtime 優先於專案和 Profile 設定。需要無人值守才指定 headless。
- Claude 寫入角色可用 Bash、Edit、Write，核准依 approval。唯讀只有 Read、Glob、Grep，固定用 default 核准，若需 git diff 由主對話提供。Codex 使用指定帳號與 on-request，可寫角色的審核者依 approval，唯讀角色固定由使用者核准。AGY 保留唯讀及指令限制。Codex、AGY 需先讀取本機專屬簡報檔，必要時請使用者核准。不要把敏感值放進簡報。
- 只有 Headless Claude 寫入角色需要額外允許且確認安全時才傳 --allow 'node --test' 這類具體前綴。AGY 保留唯讀規則，不加全域自動核可。

## 收到回報

- Team 只採信通過驗證的首輪回報。等待核准時請使用核准選項，另送一則訊息可能造成接手或中斷。畫面或 idle 不能證明交付。失敗不可自動換 runtime 重派。
- 非零退出、failed、needs_decision 或缺少驗證證據時停下說明。done 只表示該階段已回報。單獨派的階段檢查 report.verdict，e2e 看 report.checks，測試 fail、審查 request_changes 或核准頁有一條 fail 時整理有效問題交回實作，重跑測試與審查，最多自動修正兩次。仍未通過就列出阻塞點。
- 沒用 begin 的沒有流程紀錄，不用跑 verify，改成核對每個階段的回報、測試證據和實際 diff。
- 完成的 Worker 會自動關閉終端機，結果以 terminalClosed 標示。使用者想在 Herdr 續談時派工加 --keep，續談不改寫交付。needs_decision 與失敗的終端機先保留供查看，同一任務派下一個階段時才關閉。討論與使用者已接手的不自動關閉，由使用者決定何時關。討論要由 Team 接續時請使用者先關閉原終端機，或明確用 --fresh 另開。若原寫入或審查角色仍開啟，後續修正或複審改以同角色新對話接收摘要，避免同時續接。
- 設定與紀錄在 ~/.local/share/claude-team 下，依 profile 與工作目錄隔離。status --task ID 顯示最後一次執行及完整開發的 workflow.history，歷史回報在 doctor 列出的專案目錄內 ID/runs/ 各次 result.json。
