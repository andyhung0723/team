# 從頭跑到尾

用 begin 建立任務，或接續這種任務之前讀。怎麼寫簡報、等結果和處理核准，看 [dispatch.md](dispatch.md)。

## 開始

- 使用者要 Team 從頭跑到尾，而且 route auto 回傳 team 時，方向還不確定就先和使用者談完，再執行 `begin --task ID`，沿用 route 的 signal、--complex、--profile、--session。使用者要加減步驟，或只有一部分碰到外部輸入、改到規格時，加 `--with security`、`--with plan` 或 `--without e2e` 這類旗標，可以重複給，implement 不能拿掉。選用 `--token-budget N` 設定含快取的 Worker 用量提醒。新任務用新 ID，不得為跳過未通過的關卡另取 ID。
- begin 不接受 --approval，要在每次派工指定，或用 config approval 設定。
- 使用者要求隔離時，在主專案根目錄用 `begin --task ID --worktree [--base REF]`，setup 可能要跑好幾分鐘，用背景執行並等候結果。之後各階段照常從主專案目錄派工，Worker 自動使用 workflow.workspace.path。核對 diff 與未追蹤檔案時改看該路徑。Worker 看不到主目錄未 commit 的修改，有需要先告知使用者。準備失敗時依訊息排除原因再重跑同一指令。

## 照 workflow 往下走

其後每次從 `status --task ID` 或派工結果讀取 workflow.next.role，執行該角色加同一 task、profile、session 和當輪 stdin 簡報。不得固定照原始 stages 跑到底。完整開發會自動帶入前階段摘要，只有最後驗證不帶，免得照著做法去驗，簡報照 [final-check.md](../stages/final-check.md) 寫。

- workflow.status 為 ready 才執行下一階段。plan-review 退回走原 plan 修訂，有設計和繪圖就跟著重做，再由 plan-review 複審。審查、安全審查或最後驗證退回交由原 implement 修正，再從審查照原本排定的步驟重跑。最後驗證只有核准頁的項目沒過才退回，report.observations 和沒驗到的項目列給使用者決定。規劃自動修訂一次，程式合起來自動修正兩次，再被退回就停下來。Commander 判斷問題與授權範圍，不能自己修完略過複審。Claude、AGY 同角色優先續接，Codex 同模型另開唯讀複審，沿用摘要與 findings。--fresh 只重開 Session，不重設流程。
- paused 時回報原因，解決阻塞、取得必要決策或評估用量後，才對 workflow.next.role 加 --retry。
- workflow.status 為 awaiting_approval 就停下來。規格到這時候才寫，前面的設計、繪圖和審查規劃看的是 Team 自動帶入的完整規劃回報。照 [plan.md](../stages/plan.md) 把它寫成規格和核准頁給使用者看，內容要和審過的一樣，有沒解決的審查意見就一起列。使用者看過並明確說核准，才執行 `continue approve --task ID`。要改規劃用 `continue fix`，審查規劃還有意見但使用者決定照做用 `continue accept`。
- workflow.status 為 blocked 就列出沒解決的意見，問使用者要再修一次還是接受差異，再執行 `continue fix` 或 `continue accept`。
- fix 和 accept 的原因從 stdin 傳入，照使用者說的寫，會帶給後面的階段。approve、fix、accept 這三個決定都是使用者的，不要替使用者選，也不要自己編原因。

## 收尾

- 用 begin 跑的任務，`verify --task ID` 成功，而且實際 diff 與受審版本一致，才可宣告開發完成。verify 只檢查流程紀錄，不檢查工作樹。
- 交付時列出 workflow.decisions 裡接受了哪些差異。
- 有開 worktree 的，合併由使用者決定。使用者說「試用通過」就包含收掉這個變更自己的 worktree 和分支，照 [parallel.md](../stages/parallel.md) 的「收」做。
