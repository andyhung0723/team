# 執行細節

Worker 怎麼啟動、權限怎麼管、什麼時候會停下來。日常使用看 [README](../README.zh-TW.md) 就夠，這份在你要調整行為或排查問題時再看。

## 互動與無人值守

|                | 互動（interactive，預設）                      | 無人值守（headless）           |
| -------------- | ---------------------------------------------- | ------------------------------ |
| 畫面           | 各家 CLI 的原生介面                            | 只列出工具名稱、經過時間與成敗 |
| 需要核准的動作 | 見[核准方式](#核准方式)，要問你的在 Herdr 裡按 | 不會問，直接拒絕               |
| 等你核准的時間 | 不計入時限                                     | 沒有這個狀態                   |
| `--allow`      | 不支援                                         | 只給 Claude 的可寫角色         |
| 結束後的終端機 | 完成就關閉，其餘見下方                         | 成功就移除，失敗時保留         |

用哪一種，依序看：單次的 `--runtime`、專案設定、帳號設定、預設值。

```bash
node skills/team/scripts/team.ts config runtime                      # 目前的值與來源
node skills/team/scripts/team.ts config runtime headless --project   # 只改這個專案
node skills/team/scripts/team.ts config runtime reset --project
```

執行失敗時不會自動換另一種重派。

### 互動終端機何時關閉

| 交付結果                             | 終端機                             |
| ------------------------------------ | ---------------------------------- |
| 完成，包含審查退回與測試未過         | CLI 停下來之後關閉                 |
| 需要決策、失敗                       | 保留，同一任務派下一個階段時才關閉 |
| 逾時                                 | 直接關閉                           |
| 討論，或派工時加了 `--keep`          | 保留，由你關閉                     |
| 你已經接手：交付前插話，或交付後續談 | 保留，由你關閉                     |

派工結果的 `terminalClosed` 會寫有沒有關閉。關閉後對話紀錄還在，`result.json` 的 `session_id` 可以用 `claude --resume` 或 `codex resume` 接回來，記得用同一個 profile 的 `CLAUDE_CONFIG_DIR` 或 `CODEX_HOME`。

## 權限

不論哪一種，Worker 都用整理過的環境變數啟動，主對話裡的 API 金鑰與 session 不會傳進去，Worker 也不能再派工。

### 互動

| CLI    | 核准方式                                                                      | 能用什麼                                                                                   |
| ------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Claude | 可寫角色依[核准方式](#核准方式)用 `auto` 或 `default`，唯讀角色固定 `default` | 唯讀角色只有 Read、Glob、Grep，可寫角色再加 Bash、Edit、Write。不載入你平常的 MCP 伺服器   |
| Codex  | `on-request`，可寫角色由誰審核依[核准方式](#核准方式)，唯讀角色固定由你核准   | 沙盒依角色設為 `read-only` 或 `workspace-write`                                            |
| `agy`  | `request-review`                                                              | 只能擔任唯讀角色。指令只放行 `git diff`、`status`、`log`、`show`，不能寫檔、開網址或用 MCP |

已經允許過的指令可能不會再問，政策禁止的動作也可能連問都不問就失敗。

Claude 的檔案工具只讀得到工作目錄。Team 另外開放這個 repo 的 `skills/`，和這個階段設定的 skill 真正所在的資料夾，並加上規則不讓檔案工具修改它們。外掛裡的 skill 不開放，因為 Worker 不載入外掛。專案自己的 skill 要真的放在專案裡，用連結指到專案外面的當作沒有裝，免得別人的 repo 藉此讓 Worker 讀到你其他資料夾。互動模式的簡報加上說明超過一萬字時，Claude Code 只會給模型看前兩千字，所以改放在那次執行的 `brief/` 資料夾，要求 Worker 先讀完。

### 核准方式

這個設定只影響互動模式的可寫 Claude 與可寫 Codex。無人值守、`agy` 與唯讀的 Claude 不受影響，派工結果也不會有 `approval` 欄位。

**唯讀的 Codex 固定由你核准：** 審查、調查這類角色要求離開沙盒，等於離開唯讀，所以不看設定，加 `--approval auto` 也一樣。審查時可能會跳出詢問，通常是要在暫存目錄跑測試。

| 設定           | 可寫的 Claude                     | 可寫的 Codex                                          |
| -------------- | --------------------------------- | ----------------------------------------------------- |
| `auto`（預設） | auto mode，由分類器判斷           | `approvals_reviewer="auto_review"`，由審核 agent 判斷 |
| `manual`       | `default`，需要核准的動作逐次問你 | `approvals_reviewer="user"`，由你核准                 |

依序看：單次的 `--approval`、專案設定、帳號設定、預設值。設定存在紀錄目錄的 `approval.json`，不會從 repo 裡讀。

```bash
node skills/team/scripts/team.ts config approval                    # 目前的值與來源
node skills/team/scripts/team.ts config approval manual --project   # 只改這個專案
node skills/team/scripts/team.ts config approval reset --project
```

`begin` 不接受 `--approval`，因為它不會記住。請在每次派工指定，或用 `config approval` 設定。

派工與 `--dry-run` 的 `approval`、`approvalSource` 會寫這次用哪一種、從哪裡來。`approvalSource` 是 `role` 時，表示由角色固定，不是來自設定或 `--approval`。

**Claude 會先問你的指令：** 不論 `auto` 或 `manual`，Team 都會帶入一組 ask 規則。依官方文件，它在 auto mode 的分類器之前判斷，分類器不能代為同意。下表是代表寫法。清單盡量涵蓋選項放在不同位置的寫法，但不保證全部。

| 分組         | 例子                                                                                                                                                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| git          | `git push`、`git -C <dir> push`，以及會丟掉未提交修改的操作：`git reset --hard`、`git clean`、`git restore`、`git checkout -- <檔案>`、`git switch -f`、`git stash drop`、`git worktree remove`。刪除分支與標籤也會問：`git branch -D`、`git tag -d`                      |
| GitHub       | `gh pr create`、`gh pr merge`、`gh release`、`gh secret`、`gh api` 帶寫入方法或欄位，都含前面加 `-R <repo>` 的寫法                                                                                                                                                        |
| 發佈         | `npm`、`pnpm`、`yarn`、`bun` 的 `publish`，`npm unpublish`，`docker push`、`docker compose push`、`docker buildx build --push`                                                                                                                                            |
| 部署         | `npm`、`pnpm`、`yarn`、`bun` 執行名稱以 `deploy` 開頭或含 `:deploy` 的腳本，例如 `pnpm web:deploy`、`npm run --workspace web deploy`。`firebase`、`wrangler`、`fly` 的 `deploy`，`vercel` 整個都問。`firebase`、`wrangler`、`vercel` 用 `npx`、`pnpm exec` 等包起來也會問 |
| 雲端與叢集   | `gcloud`、`gsutil`、`bq`、`aws`、`kubectl` 整個都問，`terraform apply`、`destroy`，`helm` 的變更                                                                                                                                                                          |
| 資料庫用戶端 | `psql`、`mysql`、`mongosh`、`redis-cli`，看不出是不是遠端，所以整個都問                                                                                                                                                                                                   |

會丟掉修改的 git 操作只影響本機，但 Worker 預設直接在你的目錄工作，丟掉的修改救不回來，所以也會問。完整清單在 [ask-rules.ts](../src/executor/ask-rules.ts)，不能設定。

**會漏掉的寫法：** 規則比對的是 Claude 寫出的指令文字，不是安全邊界。下列寫法不會符合，在 `auto` 之下只能靠分類器判斷：

- 用路徑或其他程式包起來：`/usr/bin/git push`、`bash -c "git push"`、`env A=1 git push`。直接寫 `A=1 git push` 會符合，因為 ask 規則會略過前置的環境變數指派。
- `git checkout src/x.ts`：沒有寫 `--` 時，看不出是切換分支還是還原檔案。
- `git branch -fd <分支>`、`git branch -rd <分支>`：把短選項合併寫，而且刪除不在第一個。
- 直接刪除檔案：`rm`。
- 其他部署腳本：`make deploy`、`./deploy.sh`、`npm run release`，以及名稱中間才有 `deploy` 的 `npm run web-deploy`。
- 同一個工具裡沒列出的子指令：例如 `terraform state rm`、`firebase functions:delete`。
- `gh` 的其他寫入：例如 `gh pr comment`。
- 資料庫遷移工具：`prisma migrate deploy`、`drizzle-kit push`、`alembic upgrade` 等。
- 程式直接呼叫 API：`curl -X POST`、測試程式連到遠端。

規則也會問到同一組裡的唯讀指令，例如 `kubectl get`、`gcloud run services list`、`gh release list`。萬用字元分不出腳本名稱、參數與選項的值，所以 `npm run test -- --grep=web:deploy`、`pnpm --filter deploy-service build` 這類指令也會問。

**Codex 的差別：** Codex 不能在單次執行帶入「一定要問」的規則。Team 改在簡報與啟動訊息先寫使用者授權的上限，再寫其餘動作都沒有授權，包括提交、推送、部署、讀取雲端機密，以及簡報沒有要求的外部連線。上限不是額外授權，實際能做什麼仍以角色與簡報為準，例如簡報只准改一個檔案，就只能改那個檔案。可寫與唯讀角色的上限不同：可寫角色最多可以改工作目錄與暫存目錄，唯讀角色只能讀取與執行不改動工作目錄的檢查。審核 agent 與你可以依此判斷，Worker 遇到範圍外的動作應該停下來回報需要決策。這不是強制保證。`workspace-write` 沙盒預設不能連網，所以推送與部署通常會先觸發審核。若使用者或受信任專案的 Codex 設定開了沙盒連網（`sandbox_workspace_write` 的 `network_access`），連網動作不會觸發審核，`auto` 與 `manual` 都一樣。

**用真的 CLI 確認過的行為**（Claude Code 2.1.356、Codex 0.179.0，2026 年 12 月）：

- Claude 在 auto mode 下，`git push`、`git -C . push`、`git status --short && git push`、`A=1 git push`、`git clean`、`git reset --hard`、`git restore <檔案>`、`git checkout -- <檔案>`、`gh -R <repo> pr merge` 與 `pnpm web:deploy` 都會停下來問。審查退回後接續同一段對話，規則仍然有效。在測試用的方案下，Opus、Sonnet、Haiku 都能用 auto mode。
- 可寫的 Codex 在 `auto` 下開本機連接埠時，由審核 agent 放行，沒有問使用者。要求它推送時，它依授權範圍的說明自己停下來，沒有送審。
- 唯讀的 Codex 要在暫存目錄跑測試時，會停下來等使用者核准。使用者自己的 Codex 設定是自動審核，而且派工帶了 `--approval auto`，結果也一樣。
- `manual` 會蓋過使用者自己的 Codex 設定。

**還沒確認的行為：**

- 方案、組織或模型不支援 auto mode 時，Claude 會改成逐次核准，還是無法啟動。
- Codex 真的把推送這類動作送審時，審核 agent 是否會拒絕。

終端機關閉後，自己用 `claude --resume` 或 `codex resume` 接回對話時，不會帶 Team 的核准方式與規則。

### 無人值守

| CLI    | 行為                                                                                                  |
| ------ | ----------------------------------------------------------------------------------------------------- |
| Claude | 可寫角色自動接受工作目錄內的檔案修改。指令只放行上面四個 `git` 指令與 `--allow` 給的開頭              |
| Codex  | 靠作業系統的沙盒限制，寫不出工作目錄、連不上網、開不了連接埠。不套用你自己的 Codex 設定與已允許的規則 |
| `agy`  | 和互動相同                                                                                            |

工作需要連接埠或網路時，派工加上 `--requires port` 或 `--requires network`。如果會落到無人值守的 Codex，CLI 會在啟動前擋下來，不會跑到一半才失敗。

## 簡報與回報

- **簡報：** Claude 由本輪專用的 hook 送入。`agy` 的啟動參數只有隨機識別碼和 `brief.md` 的路徑，Codex 另外加上授權範圍的說明。任務簡報的內容不會放進啟動參數。它們可能會問你能不能讀這個檔案。
- **回報：** Claude 由同一組 hook 交回。Codex 與 `agy` 沒有對應的機制，所以改讀它們存在本機的對話紀錄，用識別碼認出是哪一輪，不會用「最新的檔案」去猜。
- **只收第一輪：** 完成前你在終端機另外送訊息，就視為你接手了。Claude 會回報需要決策，Codex 與 `agy` 會記為失敗。完成之後終端機會關閉，想繼續聊就在派工時加 `--keep`，續談不影響已經交出的回報。
- **會檢查格式：** 每個角色有自己的 JSON 格式。不合格式算失敗；互動模式的唯讀角色回報有改檔案，也算失敗。

## 時限

| 情況                   | 時限    | 到了之後                                                           |
| ---------------------- | ------- | ------------------------------------------------------------------ |
| 互動模式送出第一輪之前 | 90 秒   | 失敗並關閉終端機。通常是沒登入或讀不到對話紀錄。停在信任畫面不計時 |
| 每個階段               | 30 分鐘 | 失敗並關閉終端機                                                   |

互動模式等你核准時會暫停計時，靠的是 Herdr 回報 `blocked` 或 Claude 的核准事件。CLI 沒有送出這些訊號時，時間會照算。

## 模式

決定要自己做還是分工，依序看：

1. 環境變數 `TEAM_MODE=solo`，這會鎖定，後面都蓋不過
2. 這一則訊息的 `/team solo ...`
3. 單次的 `--mode`
4. 這個對話的 `/team solo` 或 `/team auto`
5. 專案，再來是帳號的 `config mode`
6. 預設 `auto`

對話靠 session ID 識別，Claude Code 與 Codex 會自動帶入。沒有 ID 的環境可以在啟動前設定 `TEAM_SESSION_ID`，否則對話層的設定不會保存。

solo 只擋新的派工，不會停掉已經在跑的 Worker。

## 流程關卡

從頭跑到尾先用 `begin` 建立任務，之後每次派工都要符合 `status` 裡的 `workflow.next`，不能跳過階段，也只有建立任務的那個對話能推進。單獨派某個角色就只做那一次，不會建立流程。

| 狀態                | 意思                                     | 怎麼繼續                                               |
| ------------------- | ---------------------------------------- | ------------------------------------------------------ |
| `ready`             | 可以跑下一階段                           | 派 `workflow.next.role`                                |
| `running`           | 有 Worker 在跑                           | 等它，不要重派                                         |
| `paused`            | 失敗、需要決策、缺少證據，或到了用量門檻 | 解決之後對同一階段加 `--retry`                         |
| `awaiting_approval` | 規劃做完，等你核准規格                   | `continue approve`，或 `continue fix` 再改規劃         |
| `blocked`           | 自動修正的次數用完，仍被退回             | `continue fix` 再修一次，或 `continue accept` 接受差異 |
| `approved`          | 全部通過                                 | `verify` 會成功                                        |

- **走哪幾步：** 看 [flow.ts](../skills/team/scripts/flow.ts)，建立任務時就排好並記在任務裡。之後改了定義，已經開始的任務仍照原本排好的走。
- **加減步驟：** `begin --with security --without e2e`，可以重複給。名稱打錯、拿掉實作，或有審查規劃卻沒有規劃時會拒絕，不會建立任務。
- **最後驗證：** 回報分成核准頁逐條的結果（`checks`）和探索看到的問題（`observations`）。有一條 `fail` 才退回。一條都沒驗到，或寫過了卻沒有證據，會停在 `paused`。
- **核准規格：** 標準和完整規劃完會停下來，你核准之後才派得出實作，之後退回修正不會再問一次。輕量，或用 `--without plan` 拿掉規劃的不停。程式只記錄核准，分不出是你說的還是主對話自己下的。
- **退回幾次會停：** 審查、資安審查和最後驗證合起來自動修正兩次，第三次退回就停。審查規劃自動修訂一次，還沒過就停在等你核准，附上沒解決的意見。
- **修正之後：** 程式被退回會從審查重跑到最後驗證，規劃被退回會連設計和繪圖一起重做。沿用原本的模型與強度；Claude 與 `agy` 接續同一個對話，Codex 另開新的。
- **用量門檻：** `begin --token-budget N` 在每個階段結束時才檢查，所以會超過一些。
- **平行調查：** 複雜的 `explore` 與 `search` 會同時跑兩個唯讀 Worker。其中一個失敗時整體算失敗，另一份回報仍會保留。
- **結束代碼：** `1` 是失敗，`2` 是流程暫停或卡住。

### 停下來之後怎麼接

```bash
node skills/team/scripts/team.ts continue approve --task export-csv                       # 核准規格
echo '補上分頁' | node skills/team/scripts/team.ts continue fix --task export-csv         # 再修一次
echo '下個月就下架' | node skills/team/scripts/team.ts continue accept --task export-csv  # 接受差異，往下走
node skills/team/scripts/team.ts continue --task export-csv                               # 接回斷掉的派工
```

- **原因：** `fix` 和 `accept` 要寫原因，從 stdin 傳入，沒寫會拒絕。原因會帶給後面的階段，也記在 `workflow.decisions`，`verify` 時看得到是哪一步、為什麼。
- **還有沒解決的意見時：** 不能直接 `approve`，要用 `accept` 寫下接受的原因。
- **派工的程式斷掉：** `status` 會多一個 `interrupted: true`。`continue` 會接回原本那一次，不會另外派一個。斷掉期間 Worker 已經交出結果就直接採用；終端機不在又沒有結果就算失敗，可以重試。接回之後時限重新計算。
- **還在正常執行時：** 會拒絕接續。兩個接續同時下，只有一個成功。
- **單獨派的：** 用同一個指令，但只能接回，沒有流程可以決定。
- **先看會怎樣：** 加 `--dry-run`，不會改紀錄。

## 在 worktree 裡工作

```bash
node skills/team/scripts/team.ts begin --task export-csv --worktree              # 從目前的 HEAD 開始
node skills/team/scripts/team.ts begin --task export-csv --worktree --base main  # 指定基準
```

要在主 repo 的根目錄執行。主對話與任務紀錄留在主專案，這個任務的 Worker 都在 worktree 裡工作，位置與分支記在 `status` 的 `workflow.workspace`。`--base` 只在本機找，不會 fetch。主目錄還沒 commit 的修改不會帶過去。

設定只屬於這個專案，存在紀錄目錄的 `workspace.json`，不會從 repo 裡讀，因為 `setup` 會執行指令：

```bash
node skills/team/scripts/team.ts config workspace        # 查看
node skills/team/scripts/team.ts config workspace set <<'JSON'
{ "copy": [".env"], "setup": ["pnpm install"] }
JSON
node skills/team/scripts/team.ts config workspace reset  # 還原
```

`set` 會整份取代，沒寫的欄位用預設值。`set` 與 `reset` 都可以加 `--dry-run`。

| 欄位     | 預設            | 內容                                                                                                            |
| -------- | --------------- | --------------------------------------------------------------------------------------------------------------- |
| `root`   | `../.worktrees` | 放 worktree 的目錄，相對於主 repo 根目錄。實際位置是 `<root>/<repo 名稱>-<task>`                                |
| `branch` | `team/{task}`   | 分支名稱，要包含 `{task}`                                                                                       |
| `copy`   | `[]`            | 要複製過去的檔案。只收專案內的相對路徑，而且在主專案與基準都要被 gitignore 忽略、沒有被追蹤；symlink 照原樣建立 |
| `setup`  | `[]`            | 在 worktree 裡依序執行的指令，每個最多 10 分鐘                                                                  |
| `path`   | `[]`            | 放在 PATH 最前面的絕對路徑，`setup` 與 Worker 都套用。專案要用的 Node 版本和 Team 不同時使用                    |

- **準備失敗：** 不會建立任務。目錄或分支原本就存在時，一開始就會拒絕。其他情況 Team 會收尾，但不會強制刪除：
  - worktree 沒有改動，或只多了被忽略的檔案：收掉 worktree 與分支，排除原因後重跑同一個指令即可。
  - 有改過或未追蹤的檔案，或 git 因其他原因不肯移除（例如含有 submodule）：保留 worktree 與分支，並列出清理指令。先檢查內容，確定不需要再執行，清掉之後才能重跑。
  - 分支有新的 commit：保留分支。worktree 也因為有改動而保留時，列出的清理指令只移除 worktree，不會刪除分支。
  - worktree 是 detached HEAD，而且不在原本的基準：保留 worktree 與分支，並列出 commit，因為移除後可能找不回來。
  - `setup` 用 `git update-index --assume-unchanged` 或 `--skip-worktree` 標記過的檔案，git 看不到之後的修改，收尾時會一起移除。
  - 無法確認目錄仍是這次建立的 worktree：完全不動，只列出路徑，請自行檢查。
- **`setup` 的輸出：** 失敗時會顯示最後幾行，方便查原因。不要在 `setup` 裡印出憑證。
- **還沒信任資料夾：** 互動模式照樣派工，Worker 會停在信任畫面，stderr 會寫是哪個終端機。到 Herdr 打開它選信任，Worker 就會自動繼續，不用重派。按信任之前的等待不算進時限。Team 不會代按，也不會改它們的設定。沒有用 worktree 時也一樣。
  - **Codex：** 主專案信任過，它的 worktree 就都算。每個帳號分開記。
  - **`agy`：** 只認 Worker 實際工作的資料夾，信任主專案不算，所以每個新的 worktree 都要信任一次。
  - **Claude：** 除了工作目錄，Team 開放給它讀的資料夾也要信任：這個 repo、skill 所在的其他 repo，還有簡報太長時放檔案的 `~/.local/share/claude-team`。在 git 專案裡認主專案，worktree 都算。每個帳號分開記。在信任畫面選 Yes 可能只算這一次，要以後都不問，照 stderr 印的指令在那個資料夾開一次 Claude 並選信任。
  - 信任上層資料夾，Codex 和 `agy` 都不算。Claude 只有在不是 git 專案時才算。
- **派工前檢查：** worktree 不見了、不屬於主專案，或切到別的分支時不會派工，流程狀態不變。
- **不會做的事：** 不會 commit、合併或清理完成的 worktree。

## Herdr 裡的狀態

無人值守的 Worker 會回報狀態：執行中是 `working`，完成是 `done`，需要決策或被退回是 `blocked`，失敗是 `error`。畫面不會顯示提示、模型訊息與工具參數，因為裡面可能有憑證。

```bash
hc attach <terminalName>            # 接上去看，名稱在 status 裡
hc read --lines 100 <terminalName>  # 只讀最後 100 行
hc rm <terminalName>                # 看完之後清掉
```

Worker 會掛在主對話的終端機底下。Codex 的指令由共用的背景 server 執行，環境變數裡的終端機可能早就關了，所以 Team 改用對話名稱去對 Herdr 的終端機標題。標題裡沒有對話名稱，或有兩個一樣的，就照環境變數，這時可能不會掛在主對話底下，用派工時印出的 `hc attach` 指令接上去。

## 紀錄檔

`doctor` 的 `project` 是這個專案的紀錄目錄，每次執行在 `<task>/runs/<run id>/`。會有哪些檔案，依 CLI 與執行方式而不同：

| 檔案                          | 內容                                  |
| ----------------------------- | ------------------------------------- |
| `spec.json`                   | 這次的模型、權限、簡報與回報格式      |
| `brief.md`                    | 給互動模式的 Codex 與 `agy` 讀的簡報  |
| `brief/brief.md`              | 簡報太長時，給互動模式的 Claude 讀    |
| `events.ndjson`               | 整理過的事件，一行一筆                |
| `output.ndjson`、`stderr.log` | 無人值守時 CLI 的原始輸出             |
| `result.json`                 | 回報、用量、session ID 與被拒絕的動作 |

## 排查

- **`status` 有 `interrupted: true`：** 派工的程式斷掉了，執行 `continue --task ID` 接回。不用自己刪 `active`。
- **`begin --worktree` 被中斷：** 確定 `setup` 沒有還在跑，移除留下的 worktree 與分支，再重跑同一個 `begin`。
- **90 秒內沒有收到首輪紀錄：** 直接開一次那個 CLI，確認已登入，而且信任這個專案。
- **可寫的 Claude 一啟動就失敗：** 可能是帳號或模型不支援 auto mode。執行 `config approval manual`，或派工時加 `--approval manual` 再試。
- **設定用不了：** 自己設的模型沒有工具可用，或別名被移除，只有那個角色會停下來。整份檔案讀不到，或 `.team/config.json` 放了不能放的欄位，要修好才能派工。`config show` 的 `problems` 會寫是哪個檔案，每個檔案的還原指令如下。Claude Code 裡訊息照樣送得出去，那一輪不派工。

  | 檔案                        | 內容                   | 還原                                                |
  | --------------------------- | ---------------------- | --------------------------------------------------- |
  | `config.json`               | 角色的模型             | `config reset all`，專案個人的加 `--project`        |
  | `tools.json`                | 有哪些工具             | `config tools reset`                                |
  | `models.json`               | 自己加的別名           | `config models reset all`                           |
  | `skills.json`               | 各階段的 skill         | `config skills reset all`，專案個人的加 `--project` |
  | `mode.json`                 | solo 或 auto           | `config mode reset`，專案個人的加 `--project`       |
  | repo 的 `.team/config.json` | 專案共用的模型和 skill | 手動修好，或 `config reset all --shared`            |

- **`approval.json`、`runtime.json` 或 `language.json` 損壞：** 錯誤訊息會寫是哪個檔案。用 `config approval reset`、`config runtime reset` 或 `config language reset` 重設那一層，專案層要加 `--project`。
- **Claude 登入失敗：** 錯誤訊息會寫是哪個 profile。用同一個 `CLAUDE_CONFIG_DIR` 開 Claude Code 重新登入。
