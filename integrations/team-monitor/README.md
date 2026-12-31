# Team Monitor

在本機 Herdr 的左側清單下方加入 146 px 的面板，Workspace 和 Activity 共用。面板只留目前對話的摘要：帳號、模型和 effort、進行中的 Team 流程、Context、本輪用量和帳號額度。點哪一列就在視窗打開那一頁。版面有右側面板時，右側的 Agent 面板是同一套四頁：流程、用量、環境、額度，並跟著選取的對話切換。使用 Python 3.9+ 標準函式庫，流程由 Team 的 `list` 提供，所以也要 Node 24 以上。無需伺服器或額外的模型呼叫。

## 安裝

面板裝在你自己的版面。Herdr 內建的版面重新啟動就會還原，還在用內建的 `main` 就先複製一份，Herdr 會直接切過去：

```sh
herdr-app do layout.clone '{"name":"main","as":"my-layout"}'
```

流程要靠 Team 讀，所以先照主 README 在 repo 根目錄裝好套件（`pnpm install`），再到這個目錄執行：

```sh
python3 install.py --dry-run
herdr-app check "$PWD/mods/team-monitor" && python3 install.py
```

預設裝在 Herdr 目前用的版面，要裝別的就加 `--layout 名稱`。版面要有 `sidebar` 和裡面的 `sidebar-lists`，內建的只有 `main` 有。被覆蓋的檔案會備份到 `~/.config/herdr-app/backups/team-monitor-*`。裝完 Herdr 會直接載入，沒出現就檢查 Herdr 的 layout.error 和模組錯誤。

安裝時會把 node 和這個 repo 的位置記在模組資料夾的 `team.json`，因為 Herdr 的 `PATH` 不一定找得到 node。所以要從會一直留著的資料夾安裝，不要用臨時的 worktree。

更新時重跑相同指令。刪掉或換掉那個版本的 node、搬動這個 repo，或 Team 更新流程之後也要重裝一次。流程頁讀不到時會說明原因，用量、環境和額度照常。

版面有 `panel-body` 時，右側面板放在它的 `context`。已經有別的面板叫這個名字就不動。內建的分頁列只有 Files 和 Changes 的按鈕，叫不出右側面板，這時從側欄打開視窗，四頁都在裡面。

`python3 install.py --remove` 移除每個版面裡的面板、模組檔案和指向它的快捷鍵，保留其他版面修改。要清除所有綁定和統計快取，可在移除後刪除 `~/.cache/team-monitor`。

## 目前的對話

- 第一列是工具、帳號，還有最近一次回覆用的模型和 effort。空間不夠時先縮短模型名稱。帳號顯示 `accounts.json` 的 `label`，沒寫就顯示 profile 的名稱，只有一個帳號時不顯示。AGY 的 effort 取自模型名稱。
- Claude 優先比對本機 PID，再從啟動參數取得 ID。Codex 比對終端機標題裡的對話名稱，同名時再比資料夾，並和 Codex 向 Herdr 回報的對話 ID 核對，對不上或分不出來就不猜。AGY 只看啟動參數。
- 沒有自動認出來時，點「選擇 Session」從最近 60 筆挑，同目錄優先。視窗右上角的「切換 Session」和右側面板的「切換」隨時可以改。手動選的優先，按終端機、建立時間、程式與 PID 儲存，同個 PID 內換對話後要重新選擇或恢復自動。遠端或非預設 Herdr core 未支援。

## 環境

列出這段對話實際載入的規則、skill、MCP 和外掛。內容讀自對話自己的紀錄，設定檔只用來比對，所以有好幾個帳號時不會混在一起。

- 載入的內容和現在的設定不一樣時，頁首說明差在哪、要壓縮還是重開才會更新，側欄第一列的 ↗ 前面多一個「!」。
- 點規則看這段對話載入的全文，也可以複製路徑。點 skill 的分類看每個 skill 的說明。
- 「對話」列出 Session ID、資料夾、紀錄檔和接回指令，點哪一列就複製哪一列，「全部複製」會連帳號、模型和 effort 一起複製。接回指令會切到對話開始時的資料夾，並帶上帳號的設定目錄，當初啟動時加的其他參數不會帶上。
- MCP 分成可用、要登入、連線失敗、連線中和沒載入。只寫在設定檔、這段對話沒載入的不會算成可用。
- AGY 不記錄載入了什麼，只列設定檔並註明。舊版 CLI 沒有留下紀錄的對話會說明原因，其他三頁照常。

比對的範圍有限：

- 記憶檔常常在改，不算規則改過。Codex 不比對自己的 skill 增減。
- MCP 從設定移除後，要面板之前看過它在設定裡才認得出來。從沒看過的不會標示，避免把內建的當成已移除。
- 重開對話時，紀錄只補新的 skill，不會寫少了哪些，所以外掛的 skill 是否還在，要到下次壓縮才確定。
- 啟動時用 `--settings`、`--mcp-config` 這類參數指定自己設定的對話，不和帳號設定比對。
- 看不出外掛有沒有載入時（沒有附 skill 也沒有 MCP）只列名稱。
- 載入紀錄的格式沒有公開規格，CLI 改版後可能讀不到，此時只有環境頁失效。

## 流程

- 列出這段對話最近 7 天的 Team 任務，換到別段對話做的任務只出現在最近的那段。改版前沒有記下主對話的派工不會列出。
- 最近的任務有事時，側欄第二列顯示目前這一輪的階段。全部通過、完成、退回和失敗在 30 分鐘後收起，等待派工、主對話已開始和紀錄中斷在 24 小時沒動後收起，執行中和等你處理的不收。收起的流程在「流程」頁還看得到。
- 等你核准、等你決定或暫停時，該列的外框會變色。流程視窗可拖曳，會記住位置，並固定追蹤開啟當下的終端機。
- 節點列出角色、模型、effort、token 和耗時。同一階段重試會合併並標示 `×2`。退回後另起一列，以虛線連到修正階段。主對話自己做的階段標「主對話」，只知道什麼時候開始，沒有模型、token 和耗時，也看不出接下來還有哪幾步。右下角有 ↗ 的節點，點一下可預覽 Worker 終端機，核准也在那裡操作。
- 狀態和[看進度的介面](../../docs/progress.md)一樣，由 Team 判斷。Worker 停下來要權限時顯示「等你核准」，規劃做完等你看規格時顯示「等你核准規格」。你接受差異的那一步顯示「已接受」。找不到執行中的 Worker，派工的程式也不在時顯示「紀錄中斷」，連不上 Herdr 時顯示「無法確認」。
- Headless 派工結束後才會回報 token，執行中改顯示工具次數。設定 `--token-budget` 的流程會顯示預算進度。
- 有 Worker 在跑時約 2 秒讀一次。沒有 Worker 在跑、紀錄也沒變時沿用上次的結果，最多一小時。
- 沒有使用 `begin` 的單次派工依時間排列，同時執行的派工之間沒有箭頭。面板不顯示任務簡報或回報內容。

## 通知

- **等你核准：** Herdr 只替主對話通知，Worker 等核准時不會出聲，由面板補上。停在核准超過 1.5 秒就跳通知並播放 Herdr 的 blocked 音效，點一下預覽該 Worker。核准後通知自動收掉。
- **流程卡住：** 流程還沒通過，主對話已停下且你還沒看，持續 60 秒就通知並說明停在哪個階段，點一下回到主對話。Worker 中斷不會寫在主對話，所以看過也會通知。
- 流程頁讀不到時，「流程卡住」先不通知，讀得到之後再判斷。
- 同一次停頓只通知一次。同一個對話只看 24 小時內最近的一個 `begin` 流程，單次派工不提醒。
- 通知不會自動消失，視窗被蓋住時也會播放音效，但不會跳 macOS 系統通知。

## 額度

- 側欄最下方顯示目前 Session 所屬帳號的 5h 和 7d 已用比例，70% 起變色，85% 起轉紅。點一下開啟額度頁，列出 `accounts.json` 內的全部帳號和 AGY。沒有額度紀錄時不顯示該列。
- Claude 取自各帳號 `.claude.json` 的 `cachedUsageUtilization`，並記住 `~/.cache/team-monitor/claude-statusline-input.json` 中各帳號的數字。同一個重置週期內，確定比較晚拿到的數字優先，就算比較小也一樣。閒置的對話會重寫舊數字，所以 API 時間沒有增加的不採用，分不出先後時取較大的值。後者要由你的 statusLine 指令寫入，做法在下面，沒有也能運作。Codex 取自最近 3 份 rollout 的 `rate_limits`。兩者都只在該帳號有使用時更新，卡片會標示更新時間。
- AGY 沒有本機紀錄，僅在額度頁開啟時執行 `agy -p /usage`，間隔至少 5 分鐘，也可手動更新。這個指令不消耗 token。沒有安裝 `agy` 就不顯示。
- 已過重置時間的視窗顯示 —，不沿用舊數字。
- 不讀取登入憑證或 Keychain，也不直接呼叫各家的用量 API。上述紀錄格式沒有公開規格，CLI 改版後可能讀不到，此時只有額度顯示失敗。

要讓 Claude 的額度和 Context 上限更即時，在每個 Claude 帳號的 statusLine 指令開頭存下 Claude Code 傳來的資料。裡面有對話紀錄的位置和 Session ID，所以存成只有自己讀得到：

```sh
#!/usr/bin/env bash
input=$(cat)
(
  umask 077
  cache="$HOME/.cache/team-monitor"
  mkdir -p "$cache"
  printf '%s' "$input" > "$cache/statusline.$$" &&
    mv "$cache/statusline.$$" "$cache/claude-statusline-input.json"
)
# 後面接你原本的內容，從 "$input" 讀資料
```

還沒有 statusLine，就把上面存成 `~/.claude/statusline.sh`，再加進那個帳號的 `settings.json`：

```json
{ "statusLine": { "type": "command", "command": "bash ~/.claude/statusline.sh" } }
```

## 用量

- 側欄的「本輪」是主對話從你上一句話到現在的 Input + Output 和工具次數，不含 Worker。對話壓縮和 `/model` 這類本機指令不會重新起算。
- 用量頁可切換「本輪」、「對話」和「含 Team」。「對話」累計主對話，「含 Team」再加入歸屬該對話的所有 Worker，並列出精確值、工具類型及各次派工。統計讀取本機紀錄，更新時約 2 秒輪詢，數字不變後約 8 秒。
- Context 以主對話最近一次請求的輸入近似，不累加 Worker，也不預測下一輪。上限來自 Codex 紀錄或同一 Claude Session 的 statusline。Claude Code 的百分比以可用上限計算，可能小於模型容量，所以從它回報的 token 數和百分比反推，讓面板和 statusline 一致。還不知道上限時省略百分比。Cache 為快取讀取占總輸入的比例，來源不完整顯示 —。Input 含快取，Output 含來源回報的推理，數值不能換算成訂閱額度。
- Claude / Codex 的帳號目錄和 Team 共用 `~/.config/claude-team/accounts.json`，沒有這個檔案時使用 `~/.claude` 和 `~/.codex`。AGY 共用本機 transcript。工具依事件分類計次，無法由 transcript 精確拆出每個工具的 token。舊版 Codex 只有累計快照時僅能顯示對話累計，部分統計以 ≥ 提醒。
- Team 會在每次派工寫入 `spec.team.commander`。僅加總主對話 ID、帳號和相容來源都吻合的 run。Claude 舊紀錄可由工具結果中的 Team 回報核對 runId、task、profile、role、provider 與模型別名。無法對應時略過。明細列出任務、階段、用量與結論，工具次數排除 StructuredOutput、finish 和 final_answer。Headless 依 result 及 events 統計，未回報時以 ≥ 顯示已知下限。互動式 Claude 透過 turn.json 切出該次派工，避免重算 resume 前的對話。
- SQLite 僅儲存統計、增量游標、去重雜湊、模型與關聯資料、`list` 的結果，加上環境頁要用的規則路徑、內容指紋，以及 skill、工具、MCP 和外掛的名稱。沒有對話內容、規則全文、工具參數或輸出，規則全文和 skill 說明點開時才讀。首次讀取需掃描整份紀錄，之後只解析新增的完整行。

## 驗證

```sh
python3 -B -m unittest discover -s tests
node --test tests/view.test.mjs
```

模擬測試涵蓋焦點切換、已過期回應、窄版、對話框與右側面板。安裝後請在 Herdr 切換 Workspace 和 Activity，確認面板都在底部，縮到 48 px 可開啟明細，右側的 Agent 面板會跟著選取的對話更新。
