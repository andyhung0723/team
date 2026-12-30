# 看進度的介面

給其他程式讀 Team 進度用的兩個指令，例如自己做的工作台、通知或統計。只會讀取紀錄，不會派工，也不會改任何東西。派出去的階段和主對話自己做的階段都看得到。

```bash
node skills/team/scripts/team.ts list
node skills/team/scripts/team.ts show ID
```

在哪個資料夾執行都一樣，結果是印在標準輸出的 JSON。成功時結束代碼是 0，失敗時不是 0，原因在標準錯誤輸出。沒有即時推送，要看最新的就再執行一次。

執行中的任務要問 Herdr 才知道現在的狀況，所以 `PATH` 要找得到 `hc`。找不到，或 3 秒內沒有回應，也列得出來，那幾件會標成 `unknown`。

## `list`：所有任務

列出所有帳號和專案最近 7 天動過的任務，最近動過的在前面。

| 篩選                | 結果                                                          |
| ------------------- | ------------------------------------------------------------- |
| `list ~/code/a`     | 只列這個資料夾和裡面的專案                                    |
| `--profile work`    | 只列這個帳號                                                  |
| `--days 30`         | 最近 30 天動過的，從最後一次寫下紀錄開始算                    |
| `--conversation ID` | 只列 `session` 是這段對話的，換到別段對話做的任務不會重複出現 |

加上 `--stages`，每件任務會多出 `approval` 和 `stages`，內容和 [`show`](#show一件任務的每個階段) 的一樣，畫面要一次顯示好幾件時不用一件一件查。

輸出有 `version`、`generatedAt`、`tasks` 和 `unreadable`。`unreadable` 是讀不到的紀錄檔或資料夾的位置，其他任務照列。

每件任務的欄位，沒有資料的是 `null`：

| 欄位          | 內容                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------- |
| `id`          | 給 `show` 用的 ID，同一件任務不會變                                                           |
| `task`        | 建立時取的任務名稱，不同專案可能同名                                                          |
| `profile`     | 帳號                                                                                          |
| `project`     | 專案路徑。改版前的任務可能查不到                                                              |
| `session`     | 最近在做這件任務的主對話，有 `id` 和 `provider`。`provider` 是 `claude`、`codex` 或 `unknown` |
| `kind`        | `flow` 是用 `begin` 從頭跑到尾的任務，`dispatch` 是主對話一步一步來的，每一步自己做或單獨派   |
| `tier`        | 等級，只有 `flow` 才有                                                                        |
| `status`      | 現在的狀態，見[狀態](#狀態)                                                                   |
| `phase`       | 目前的階段。停下來或做完時是最後做的那一步                                                    |
| `reason`      | 停下來或失敗的原因，可能是一句話或代碼                                                        |
| `tokenBudget` | `begin` 時用 `--token-budget` 設的 Worker 用量上限                                            |
| `terminals`   | 正在執行的 Worker 的終端機名稱，可以用 `hc attach` 打開。剛派出去或剛結束的那一刻可能是空的   |
| `startedAt`   | 第一次派工，或主對話開始第一個階段的時間                                                      |
| `updatedAt`   | 最後一次寫下紀錄的時間                                                                        |

## `show`：一件任務的每個階段

`show ID` 的輸出有 `version`、`generatedAt`、`task`、`approval`、`decisions`、`stages` 和 `unreadable`。

- `task` 和 `list` 的欄位一樣。
- `approval` 是規格的核准，`pending` 還沒核准，`given` 核准了，不用核准的是 `null`。
- `decisions` 是使用者做過的決定，有 `kind`、`phase` 和 `at`。`kind` 是 `approve`、`fix` 或 `accept`。
- `stages` 照先後順序，後面接著還沒做的階段。退回重做的各算一次。

每個階段的欄位，沒有資料的是 `null`：

| 欄位         | 內容                                                                 |
| ------------ | -------------------------------------------------------------------- |
| `runId`      | 這次執行的 ID                                                        |
| `phase`      | 階段名稱，重做的會不一樣，例如 `fix`、`re-review`                    |
| `role`       | 角色，重做也不變。最後驗證是 `e2e`                                   |
| `executor`   | `commander` 是主對話自己做，`team` 是派給 Worker                     |
| `status`     | 這一步的狀態                                                         |
| `verdict`    | 審查是 `approve` 或 `request_changes`，測試和驗證是 `pass` 或 `fail` |
| `reason`     | 停下來或失敗的原因，可能是一句話或代碼                               |
| `provider`   | `claude`、`codex` 或 `agy`                                           |
| `model`      | 模型的完整名稱                                                       |
| `alias`      | 模型的簡稱                                                           |
| `effort`     | effort                                                               |
| `terminal`   | 終端機名稱，做完之後多半已經關閉                                     |
| `startedAt`  | 開始時間                                                             |
| `finishedAt` | 結束時間                                                             |
| `tokens`     | 用量，有 `input` 和 `output`，CLI 沒回報就是 `null`                  |

加上 `--full` 才會多出簡報 `brief`、回報 `report` 和決定的 `reason`。裡面有任務內容和程式碼，要送到別的服務之前先想清楚。

## 狀態

| 狀態                 | 意思                                            | 任務 | 階段 |
| -------------------- | ----------------------------------------------- | ---- | ---- |
| `ready`              | 可以派下一步                                    | ●    |      |
| `started`            | 主對話開始做這一步了，看不出做完沒有            | ●    | ●    |
| `running`            | 執行中                                          | ●    | ●    |
| `waiting_permission` | Worker 停下來，等使用者在終端機核准或信任資料夾 | ●    | ●    |
| `awaiting_approval`  | 規劃做完，等使用者核准規格                      | ●    |      |
| `needs_decision`     | 等使用者決定                                    | ●    | ●    |
| `paused`             | 停住了，看 `reason`                             | ●    | ●    |
| `lost`               | 中斷了，用 `continue` 接回                      | ●    | ●    |
| `unknown`            | 連不上 Herdr，無法確認                          | ●    | ●    |
| `changes_requested`  | 審查或驗證退回                                  | ●    | ●    |
| `failed`             | 執行失敗                                        | ●    | ●    |
| `done`               | 做完了。`flow` 是整個流程都通過                 | ●    | ●    |
| `accepted`           | 退回了，但使用者接受差異                        |      | ●    |
| `pending`            | 還沒輪到                                        |      | ●    |

## 主對話自己做的階段

主對話進到一個階段之前會執行 `guide 階段 --task ID` 讀說明，這時記下一筆，所以程式只知道什麼時候開始：

- 最後一筆是 `started`。可能正在做、做完了，或停下來等使用者，紀錄看不出來，`updatedAt` 很久沒變多半是停住了。
- 往下一個階段走，前一筆就變成 `done`。
- 沒有 `runId`、`verdict`、`model`、`finishedAt` 和 `tokens`。
- 前一次或下一次派出去的就是這個階段，只列派出去的那一筆，因為派工前和看結果時也會讀說明。同一個階段連續讀幾次算一筆。
- Worker 還在跑時先讀了下一步的說明，任務照 Worker 的狀態，交付後再讀一次才算接手。
- 用 `begin` 的任務每一步都派出去，不另外記。
- 派過工的任務要有 `state.json` 才判斷得出狀態。檔案不見時只列進 `unreadable`，下次派工後恢復正常。

任務照資料夾分開。規劃在主目錄做、實作在 worktree 做，會是 `task` 相同、`project` 不同的兩件。

## 版本

`version` 現在是 1。拿掉欄位、改名或改變意思才會加一，加欄位和加狀態不會。遇到不認得的欄位就略過，不認得的狀態當成 `unknown`。
