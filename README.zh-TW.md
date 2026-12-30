# Team

[![CI](https://github.com/andyhung0723/team/actions/workflows/ci.yml/badge.svg)](https://github.com/andyhung0723/team/actions/workflows/ci.yml)

[English](README.md) | 繁體中文

讓 Claude Code、Codex 與 Antigravity CLI（`agy`）在同一台電腦上分工開發。

你在平常用的 CLI 裡提需求，那個對話就是總指揮：它替工作定等級、挑階段，規劃和實作自己做，審查和驗證交給沒寫這段程式的模型。流程只給建議，你一句話就能加減。

```mermaid
flowchart TB
  subgraph clarify["先弄清楚，遇到才加"]
    direction LR
    explore[理解專案] ~~~ search[搜尋] ~~~ research[研究] ~~~ debug[除錯] ~~~ discuss[討論]
  end
  subgraph spec["定規格"]
    direction LR
    plan[規劃] --> design[設計、繪圖] --> planReview[審查規劃] --> approve([你核准])
  end
  subgraph build["做完，再挑錯"]
    direction LR
    implement[實作] --> review[審查] --> security[資安審查] --> final[最後驗證] --> try([你試用])
    final -. 有必修就退回 .-> implement
  end
  subgraph ship["交付"]
    direction LR
    merge[封存規格、合併] --> golive([你說上線]) --> release[上線、複查]
  end
  clarify --> spec --> build --> ship

  classDef maybe stroke-dasharray:4 3
  classDef stop fill:#ffe3dc,stroke:#c2412d,color:#5a1b10
  class explore,search,research,debug,discuss,design,planReview,security maybe
  class approve,try,golive stop
```

紅色的地方會停下來等你，虛線框的階段符合情況才走。

## 你說什麼，會走哪幾步

| 你說                     | 會怎麼跑                                                                    |
| ------------------------ | --------------------------------------------------------------------------- |
| 幫我理解一下這個專案     | 理解專案，然後回報。不改檔，也不開服務                                      |
| 接著上次做               | 看分支、規格和 PR，先報做到哪裡，再回到原本那一步                           |
| 比較一下這兩種做法       | 研究，先給一個建議。方向還定不下來就討論                                    |
| 這個沒反應，幫我看為什麼 | 除錯，停在原因。你說要修才定等級，先寫重現問題的失敗測試再改                |
| 這裡加一個篩選           | 通常是輕量：實作、審查、最後驗證，你試用過才合併                            |
| 照這份需求做出來         | 通常是標準：先規劃，太大就拆成幾塊，你核准後才實作                          |
| 幫我 review 這個 PR      | 審查，只列問題，不動手                                                      |
| 讓 Team 從頭跑到尾       | 每個階段各開一個終端機，上一步沒通過就不能往下，見[從頭跑到尾](#從頭跑到尾) |

### 等級

一定會走的步驟：

- **小改**：實作 → 最後驗證
- **輕量**：實作 → 審查 → 最後驗證
- **標準**：規劃 → 你核准 → 實作 → 審查 → 最後驗證
- **完整**：規劃 → 審查規劃 → 你核准 → 實作 → 審查 → 資安審查 → 最後驗證

其他步驟符合情況才加，例如標準碰到外部輸入，就多一步資安審查。每個等級合併前都會等你看過結果。怎麼判斷等級、什麼情況加哪一步，看[階段索引](skills/team/stages/README.md)。每個階段的做法各有一份說明，自己做或派給 Worker 都讀同一份，沒做的階段記一行原因。

### 一次 OK 包含到哪

| 你說     | 就包含                                                  | 還是會另外問                         |
| -------- | ------------------------------------------------------- | ------------------------------------ |
| 核准     | 這個分支的 commit、push、開 draft PR、起本機預覽        | 範圍變大，或 push 就會部署的分支     |
| 上測試機 | 部署到測試機一次                                        | 再部署一次、改測試機的資料庫         |
| 試用通過 | 封存規格、CI 過了就合併，收掉這個變更的 worktree 和分支 | 合併就會自動部署，或要別人核准的專案 |
| 上線     | 部署這一版，包含切流量                                  | 遠端資料庫寫入和改權限，每一筆都問   |

完整的規則在[交付](skills/team/stages/deliver.md)。想要不一樣的，寫在你自己的 `CLAUDE.md`、`AGENTS.md` 或專案的 `AGENTS.md`，例如「試用通過也不要自動合併」，會蓋過這裡的做法。

### 每個階段用哪些 skill

階段說明只寫做法，要用哪些 skill 全部由設定決定。這個 repo 不附其他 skill，沒設就一個都沒有，流程照樣走得完。

你裝在 Claude Code 或 Codex 的 skill 都可以加，外掛裡的、專案自己的 `.claude/skills` 和 `.agents/skills` 也行。用講的就好，例如「審查的時候都要看 code-review」「這個專案實作都要看 api-conventions，大家共用」。對應的指令：

```bash
node skills/team/scripts/team.ts config skills
node skills/team/scripts/team.ts config skills add review code-review
node skills/team/scripts/team.ts config skills add implement api-conventions --shared
node skills/team/scripts/team.ts config skills remove review code-review
node skills/team/scripts/team.ts config skills reset implement --shared
node skills/team/scripts/team.ts guide implement
```

只打 `config skills` 會列出每個階段有哪些 skill、哪一層加的、有沒有裝。`reset` 只清掉一層，加的時候用什麼旗標，清的時候就用一樣的。`guide` 會印出一個階段的說明和 skill，加上 `--task ID` 會記下做到這一步，`list` 和 `show` 就看得到主對話自己做的階段。

階段的名稱是[階段說明](skills/team/stages/README.md)的檔名，例如理解專案是 `explore`，最後驗證是 `final-check`。

- 帳號、專案共用（`--shared`）、專案個人（`--project`）三層會加在一起，後面的可以拿掉前面加的。
- 每個 profile 只看自己的設定，也只在自己的 Claude、Codex 資料夾裡找。沒裝的會提醒，然後照樣往下走。
- 主對話和 Worker 拿到同一份清單，由模型看說明判斷用不用得到。Worker 只能讀，外掛裡的只有主對話用得到。

## 需要什麼

- Node 24 以上、pnpm
- [Herdr](https://herdr.dev/) 的 `hc`，一定要有，Worker 都跑在它的終端機裡
- 已登入的 `claude` 或 `codex`，至少一個。兩個都有再加上 `agy`，審查和驗證比較換得到不同的模型。沒有的要先說，見[有哪些工具](#有哪些工具)

階段說明還會用到下面這些，沒有也能跑，那一步會換做法或寫明沒驗到：

- [OpenSpec](https://github.com/Fission-AI/OpenSpec)：管規格。專案沒有裝，就把規格寫在 issue 或 PR
- [chrome-devtools 的 MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)：除錯和最後驗證時操作畫面。建議加 `--isolated`，每次用乾淨的瀏覽器，不然會留著之前的登入
- context7：查套件的官方文件

平常在 macOS 上使用。自動測試跑在 Linux，但沒有在 Linux 上實際派工過。

## 安裝

```bash
git clone https://github.com/andyhung0723/team.git && cd team
pnpm install
mkdir -p ~/.claude/skills && ln -s "$PWD/skills/team" ~/.claude/skills/team
mkdir -p ~/.agents/skills && ln -s "$PWD/skills/team" ~/.agents/skills/team
node skills/team/scripts/team.ts doctor
```

`~/.claude` 那行給 Claude Code，`~/.agents` 那行給 Codex，只跑你有在用的。用 [Loadout](https://github.com/andyhung0723/agent-loadout) 管理 skill 的話，改成登記在它的設定檔。

`doctor` 會列出找到的 CLI、目前的帳號與紀錄存放的位置，不會啟動模型。有設定要用但沒裝的列在 `missing`，照 `fix` 那一行貼上去就好。

### Claude Code 自動路由（選用）

裝了 hook，你說「理解一下這個專案」就會自動分工，不必每次輸入 `/team`。

```bash
sh scripts/team-hooks.sh print
```

它會依 repo 所在的位置印出設定，把 `hooks` 併進 `~/.claude/settings.json`，再重開 Claude Code。用 Loadout 管理設定的話，改用 `plan` 預覽、`apply` 套用。

裝之前要知道兩件事：

- 它會擋下 Claude Code 原生的 `Agent` 與 `Task`，所有專案都一樣，solo 模式也不例外。要還原看[解除安裝](#解除安裝)。
- 設定檔壞掉，或 `CLAUDE_CONFIG_DIR` 對不到任何帳號時，訊息照樣送得出去，但那一輪不派工，主對話會先告訴你怎麼修。帳號的設定見[多個帳號](#多個帳號)。

### 每次開發都照流程走（選用）

沒裝 hook，或用的是 Codex，由模型看 skill 的說明決定要不要用。想每次都照流程走，把這段貼進 `~/.claude/CLAUDE.md` 或 `~/.codex/AGENTS.md`：

```markdown
# 開發流程

- 開發工作先用 team skill 定等級、挑階段，報一行再動手。進到每個階段前先讀那個階段的說明，solo 模式也一樣。
- 派工只走 Team，不用原生的 subagent。
```

## 更新與解除安裝

### 更新

在你 clone 的資料夾裡執行：

```bash
git pull && pnpm install
node skills/team/scripts/team.ts doctor
```

有用面板的話要重新安裝，因為它是複製過去的：

```bash
python3 integrations/team-monitor/install.py
```

先等執行中的 Worker 跑完。skill 是連到這個資料夾的連結，所以更新後所有專案立刻用新版，已經開著的對話可能還照舊的內容做。hook 只有搬過資料夾才要重新 `print`。

`main` 是最新的版本。想固定在某一版，就切到那個 tag，例如 `git checkout v0.1.0`。每一版改了什麼看[更新紀錄](CHANGELOG.md)（英文）。

### 解除安裝

1. **先拿掉 hook：** 在 `~/.claude/settings.json` 的 `hooks` 裡，刪掉指令含有 `claude-hook.ts` 的三筆，再重開 Claude Code。沒拿掉之前，所有專案都還是用不了原生的 `Agent` 與 `Task`。用 Loadout 裝的，改成從它的設定檔移除 `team-claude` 和 `team-native-guard`。
2. **你自己的規則：** 把「開發流程」那一段貼進 `CLAUDE.md` 或 `AGENTS.md` 的話，刪掉它。
3. **面板和連結：** 在你 clone 的資料夾裡執行，沒裝過面板就跳過第一行。`rm` 只會刪掉連結。

   ```bash
   python3 integrations/team-monitor/install.py --remove
   rm -f ~/.claude/skills/team ~/.agents/skills/team
   ```

4. **設定和紀錄：** 不會自動刪除，要不要刪由你決定。第一個裡面有你的簡報、回報和 session ID。
   - `~/.local/share/claude-team`
   - `~/.config/claude-team`
   - `~/.cache/team-monitor` 和 `~/.config/herdr-app/backups/team-monitor-*`，還有為了面板加進 statusLine 腳本的那幾行
5. **worktree：** 用 `begin --worktree` 開的任務，會留在專案旁邊的 `.worktrees`。移除之前，先在各個專案用 `git worktree list` 看過。

最後刪掉你 clone 的資料夾。有好幾個帳號的話，每個帳號的資料夾都要做第 1、2 步，並刪掉連結。

## 使用

在 Claude Code 裡：

| 輸入                                           | 結果                             |
| ---------------------------------------------- | -------------------------------- |
| `/team 討論會員權限，先不要改程式`             | 釐清需求，不動檔案               |
| `/team 實作匯出 CSV`                           | 定等級後開發，挑錯的階段才派出去 |
| `/team 從頭跑到尾，實作匯出 CSV`               | 每個階段都派出去                 |
| `/team solo 先理解這個專案`                    | 這一次由目前的對話自己做         |
| `/team solo`、`/team auto`                     | 這個對話之後都自己做，或恢復分工 |
| `/team 只把這個專案的 review 改成 carbon high` | 換掉某個角色的模型               |
| `/team last-route`                             | 看上一次怎麼分工                 |

也可以直接用 CLI 預覽，不會啟動模型：

```bash
node skills/team/scripts/team.ts route auto --signal sensitive
node skills/team/scripts/team.ts config show
```

完整的規則從 [SKILL.md](skills/team/SKILL.md) 看起，少用的分成[派工](skills/team/references/dispatch.md)、[從頭跑到尾](skills/team/references/begin.md)和[設定](skills/team/references/settings.md)三份，模型用到才讀。權限、時限與排查方式在[執行細節](docs/runtime.md)。

### 從頭跑到尾

說「讓 Team 從頭跑到尾」會用 `begin` 建立任務，每個階段都派出去。它和日常開發照同一份定義（[flow.ts](skills/team/scripts/flow.ts)），差別是由程式照順序擋，不能跳過。小改不走這條。

- **加減步驟：** 用 `begin --with security`、`--without e2e`，實作不能拿掉。測試由實作的模型先寫，要另外補就單獨派 `test`。
- **等你核准：** 標準和完整規劃完會停下來，核准後才實作。
- **退回修正：** 審查、資安審查和最後驗證合起來自動修正兩次，審查規劃一次。還是沒過就停下來，由你選再修一次或接受差異。最後驗證只有核准頁的項目沒過才退回，探索時看到的其他問題列出來給你決定。
- **派工的程式斷掉：** 用 `continue` 接回原本那一次，見[執行細節](docs/runtime.md#停下來之後怎麼接)。

### 有哪些工具

預設當作 `claude`、`codex`、`agy` 三個都有。少了哪個，說一次就好，每個角色會從你有的裡面挑：

```bash
node skills/team/scripts/team.ts config tools claude
node skills/team/scripts/team.ts config tools claude codex
node skills/team/scripts/team.ts config tools reset
```

有的都要列出來。第一行是只有 Claude 的寫法，`reset` 會回到三個都有。

`claude` 和 `codex` 至少要有一個，因為 `agy` 只能讀。做不了的只有兩件事：沒有 Codex 不能繪圖，只有 Codex 時討論改由主對話做。Claude 的 Worker 沒有瀏覽器，沒有 Codex 的話，最後驗證的畫面要由主對話操作。

### 預設模型

由左到右，用第一個你有的：

| 角色                   | 一般                                                         | 複雜                                                              |
| ---------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------- |
| 理解專案               | neon high → sol medium → sonnet medium                       | 相同，另外加派一個搜尋                                            |
| 搜尋                   | sol medium → sonnet medium → neon high                       | 相同，派兩個                                                      |
| 研究、除錯、討論、規劃 | neon high → opus high → astra high                           | fable xhigh → astra xhigh → neon xhigh                            |
| 審查規劃               | neon high → astra high → fable high → sol high → opus high   | neon xhigh → astra xhigh → opus xhigh → sol xhigh → fable xhigh   |
| 設計                   | opus high → astra high                                       | 相同                                                              |
| 實作                   | opus medium → astra medium                                   | 相同                                                              |
| 繪圖                   | astra medium                                                 | 相同                                                              |
| 測試                   | sol medium → sonnet medium                                   | 相同                                                              |
| 最後驗證               | sol medium → sonnet medium → astra medium → opus medium      | 相同                                                              |
| 審查                   | astra high → neon high → fable high → sol high → opus high   | astra xhigh → neon xhigh → fable xhigh → sol xhigh → opus xhigh   |
| 資安審查               | carbon high → astra high → fable high → sol high → opus high | carbon xhigh → astra xhigh → fable xhigh → sol xhigh → opus xhigh |

挑錯的角色會跳過被檢查的那個模型：審查規劃跳過規劃用的，審查、資安審查和最後驗證跳過實作用的。所以三個工具都有時，一般的審查規劃用的是 astra。這個順序沒有比較過品質，照自己的喜好改就好。

### 換成自己喜歡的模型

用講的就可以，例如「這個專案的審查改用 carbon，大家共用」。對應的指令：

```bash
node skills/team/scripts/team.ts config set review carbon high
node skills/team/scripts/team.ts config set review carbon high --project
node skills/team/scripts/team.ts config set review carbon high --shared
node skills/team/scripts/team.ts config reset review
node skills/team/scripts/team.ts config models set mini codex gpt-6.3-mini
node skills/team/scripts/team.ts config show
```

- **範圍：** 不加旗標是這個帳號。`--project` 是這個專案、只有你，`--shared` 是這個專案、大家共用。
- **還原：** `config reset`，設定時用什麼旗標就加一樣的。
- **查看：** `config show` 會列出每個角色用什麼、是哪一層決定的。

`config models set` 可以新增別名，或換掉內建別名的模型。別名最多 6 個小寫英數字，內建的在 [models.ts](skills/team/scripts/models.ts)。自己指定的不受上面「跳過」的限制，只有審查規劃和規劃同一個模型時還是會擋。

後面的蓋過前面的：

1. 內建預設
2. 帳號
3. 專案共用：repo 裡的 `.team/config.json`
4. 專案個人：只在這台電腦，照執行時的資料夾記
5. 這一次：派工時的 `--model`、`--effort`

`.team/config.json` 跟著 repo commit，clone、worktree 和子資料夾都讀得到。它只收角色的模型和各階段的 skill 名稱，放了別的欄位或檔案路徑會在派工前停下來，免得 clone 一個 repo 就放寬你的權限或執行指令：

```json
{
  "roles": {
    "review": { "model": "carbon", "effort": "high" }
  },
  "skills": {
    "implement": ["api-conventions"]
  }
}
```

裡面指定的模型你沒有，就略過那一條，改用你這個帳號的設定，沒設定就用內建的，並列在 `skipped`。

### Worker 用什麼語言回報

沒設就用任務簡報的語言。想固定下來：

```bash
node skills/team/scripts/team.ts config language "繁體中文（台灣）"
node skills/team/scripts/team.ts config language English --project
node skills/team/scripts/team.ts config language reset
```

不加旗標是這個帳號，`--project` 是這個專案、只有你。還原用 `reset`，加一樣的旗標。

這只管 Worker 的回報。主對話用什麼語言，照你在 Claude Code 或 Codex 的設定。階段說明和指令的訊息目前只有中文。

## 多個帳號

只有一個帳號，而且設定放在 `~/.claude` 和 `~/.codex`，就不用設，它的 profile 叫 `default`。

有兩個以上，或放在別的地方，建立 `~/.config/claude-team/accounts.json`，寫了就以它為準：

```json
{
  "default": { "claude": "~/.claude", "codex": "~/.codex" },
  "client-a": {
    "claude": "~/accounts/a/claude",
    "codex": "~/accounts/a/codex",
    "label": "客戶 A"
  }
}
```

名稱自己取。已經用過一陣子的話，原本那個帳號沿用 `default`，之前的設定和紀錄才接得上。`label` 是 [Team Monitor](integrations/team-monitor/README.md) 顯示的名稱，不寫就顯示 profile 的名稱。

Team 依 `CLAUDE_CONFIG_DIR` 或 `CODEX_HOME` 認出你用的是哪個帳號，Worker 會用同一個帳號，設定與紀錄也分開存放。有哪些工具、模型別名、角色的模型、各階段的 skill 和回報的語言，每個 profile 各設各的。

`agy` 不分帳號，所有 profile 共用。

## 權限與資料

- **預設直接改目前的目錄：** 要隔離時，建立任務加上 `begin --worktree`，Worker 會在獨立的 git worktree 工作。Team 不會自己合併或清理，你說試用通過之後才由主對話收，見[執行細節](docs/runtime.md#在-worktree-裡工作)。
- **預設自動核准一般動作：** 互動模式的可寫 Claude 用 auto mode，由 Claude 的分類器判斷；可寫的 Codex 由獨立的審核 agent 判斷。想逐次核准，執行 `config approval manual`，或派工時加 `--approval manual`。需要你核准時在 Herdr 裡按，Team 不會代按。無人值守時才用 `--runtime headless`。
- **唯讀的 Codex 固定由你核准：** 審查、調查這類角色要求離開沙盒，等於離開唯讀，所以不受 `config approval` 與 `--approval` 影響。
- **常見的遠端或不可逆動作仍會問：** Team 替可寫的 Claude 帶入規則，涵蓋常見寫法的 `git push`、會丟掉未提交修改的 git 操作（例如 `git reset --hard`、`git clean`、`git restore`）、建立或合併 PR、發佈、部署、`gcloud` 與 `aws` 等雲端工具，以及資料庫用戶端。規則比對的是指令文字，換個寫法就可能漏掉。Codex 沒有對應的規則，只在簡報與啟動訊息寫明授權上限，實際以角色與簡報為準，範圍外的動作要它自己停下來，不是強制保證。範圍與漏掉的寫法見[執行細節](docs/runtime.md#核准方式)。
- **auto mode 不一定能用：** 它需要方案、組織與模型都支援，不支援時會怎樣還沒確認過。可寫的 Claude 啟動失敗時，先改用 `manual` 試試。
- **完成後自動關閉終端機：** 需要你決定、失敗、討論，以及你已經接手的會留著。想留著續談，派工時加 `--keep`，見[執行細節](docs/runtime.md#互動終端機何時關閉)。
- **角色分唯讀與可寫：** 規劃、調查與審查是唯讀的；`agy` 只能擔任唯讀角色。
- **Worker 不會自己 commit、push 或部署：** 這是寫在簡報裡的要求，不是沙盒。真正的限制來自各家 CLI 的權限設定。
- **紀錄存在本機：** 簡報、原始輸出、回報與 session ID 都在 `~/.local/share/claude-team`，不會自動刪除。不要把憑證寫進簡報。

## 已知限制

- 核准和接受差異由主對話下指令，程式分不出是不是你說的。
- `verify` 只能用在 `begin` 開始的任務，而且只檢查流程紀錄，不檢查工作目錄。通過審查之後又改了程式，要自己重新驗證。
- hook 只認得 `/team solo` 與 `/team auto` 這種寫法。用口語說「接下來都自己做」時，由主對話依 SKILL.md 切換。
- Codex 與 `agy` 的互動模式靠讀取它們的本機對話紀錄取得回報，紀錄格式改變時可能失效。
- `begin --worktree` 準備到一半斷掉，要自己移除留下的 worktree 和分支，再重跑一次，見[排查](docs/runtime.md#排查)。

## 目錄

| 路徑                        | 內容                                         |
| --------------------------- | -------------------------------------------- |
| `skills/team`               | Skill、CLI、路由與流程關卡                   |
| `skills/team/stages`        | 等級、階段和每個階段的做法                   |
| `skills/team/references`    | 派工、從頭跑到尾和設定的規則                 |
| `skills/team/templates`     | 核准頁的範本                                 |
| `src/executor`              | 執行層：啟動各家 CLI、讀事件、判定結果       |
| `src/workspace`             | 建立 worktree、複製檔案與準備環境            |
| `docs/runtime.md`           | 權限、時限、流程關卡與排查                   |
| `docs/progress.md`          | 其他程式怎麼讀 Team 的進度                   |
| `scripts/team-hooks.sh`     | 產生或安裝 Claude Code hook                  |
| `integrations/team-monitor` | Herdr 的派工流程、用量、環境與額度面板，選用 |

其他程式要看所有任務的進度，用 `list` 和 `show`，格式見[看進度的介面](docs/progress.md)。

執行層可以單獨給其他專案使用，例如 `import { AgentRunner } from 'team/executor/agent-runner.ts'`。用 `link:` 安裝；Node 不會執行 `node_modules` 裡的 TypeScript，所以從 git 或 registry 安裝目前行不通。

## 開發

```bash
pnpm typecheck
pnpm exec prettier --check .
pnpm test
(cd integrations/team-monitor && python3 -B -m unittest discover -s tests && node --test tests/view.test.mjs)
```

測試用假的 CLI，不會花模型額度。有安裝 `hc` 時，其中幾項會真的開終端機，用完就移除。

每次 push 到 `main` 與每個 PR 都會在 GitHub Actions 跑同一組檢查，另外用 gitleaks 掃描整個 git 歷史。

這個 repo 只放流程和派工。某個工具、語言或公司專用的 skill 不放這裡，由使用的人自己裝、自己設定。

要回報問題或送修改，看[參與開發](CONTRIBUTING.md)（英文，用中文回報也可以）。安全性問題請照[安全政策](SECURITY.md)（英文）私下通報。

## 授權

[MIT](LICENSE)
