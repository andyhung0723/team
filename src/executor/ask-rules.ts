import type { Access } from './run-spec.ts';

/*
 * 互動模式的可寫 Claude 要先問使用者的指令。ask 規則在 auto mode 的分類器之前判斷，分類器不能代為同意。
 * 比對的是 Claude 寫出的指令文字，這是下限，不是窮舉，也不是安全邊界。
 * 結尾一律用不加空白的 *，不帶參數的寫法才會符合。
 * 選項可能出現在子指令的前面或中間，一定以 - 開頭，所以另外列「-*」，減少誤中參數裡的同名文字。
 * 萬用字元分不出腳本名稱、參數與選項的值，發佈與部署寧可多問，也不要漏掉。
 */
function cross(prefixes: string[], commands: string[]) {
  return prefixes.flatMap((prefix) => commands.map((command) => prefix + ' ' + command));
}

export const ASK_RULES = [
  // git：推送，以及會丟掉未提交變更、刪除分支或標籤的本機操作
  ...cross(
    ['git', 'git -*'],
    [
      'push*',
      'clean*',
      'reset *--hard*',
      'restore*',
      'checkout* --*',
      'checkout* -f*',
      'checkout .*',
      'switch* --discard-changes*',
      'switch* --force*',
      'switch* -f*',
      'stash drop*',
      'stash clear*',
      'worktree remove*',
      'branch* -D*',
      'branch* -d*',
      'branch* --delete*',
      'tag* -d*',
      'tag* --delete*',
    ],
  ),
  // gh：api 只問會寫入的參數
  ...cross(
    ['gh', 'gh -*'],
    [
      'pr merge*',
      'pr create*',
      'release*',
      'workflow run*',
      'repo delete*',
      'repo edit*',
      'secret*',
    ],
  ),
  'gh pr -* merge*',
  'gh pr -* create*',
  'gh workflow -* run*',
  ...cross(
    ['gh api*', 'gh -* api*'],
    ['-X*', '--method*', '-f*', '--field*', '--raw-field*', '-F*', '--input*'],
  ),
  // 發佈套件與映像
  ...cross(
    [
      'npm',
      'npm -*',
      'pnpm',
      'pnpm -*',
      'pnpm recursive*',
      'yarn',
      'yarn -*',
      'yarn npm',
      'yarn workspace*',
      'bun',
      'bun -*',
    ],
    ['publish*'],
  ),
  ...cross(['npm', 'npm -*'], ['unpublish*']),
  ...cross(['docker', 'docker -*'], ['push*', 'image push*', 'compose* push*', 'manifest push*']),
  'docker *--push*',
  // 名稱以 deploy 開頭或含 :deploy 的套件腳本
  ...cross(
    ['npm run', 'npm run-script', 'pnpm', 'pnpm run', 'yarn', 'yarn run', 'bun', 'bun run'],
    ['deploy*', '-* deploy*', '*:deploy*'],
  ),
  ...cross(['npm -*', 'pnpm recursive*', 'yarn workspace*'], ['deploy*', '*:deploy*']),
  // 雲端與叢集：gcloud、gsutil、bq、aws、kubectl 無法可靠區分讀寫，整個都問
  'gcloud*',
  'gsutil*',
  'bq*',
  'aws*',
  'terraform *apply*',
  'terraform *destroy*',
  'kubectl*',
  'helm *install*',
  'helm *upgrade*',
  'helm *rollback*',
  'helm *delete*',
  'helm *push*',
  // 部署 CLI：vercel 不帶子指令就是部署，整個都問
  'vercel*',
  'firebase *deploy*',
  'wrangler *deploy*',
  'fly *deploy*',
  'flyctl *deploy*',
  // 資料庫用戶端：看不出是不是遠端，整個都問
  'psql*',
  'mysql*',
  'mongosh*',
  'redis-cli*',
  // 用套件執行器包起來的部署
  ...cross(
    [
      'npx',
      'npx -*',
      'npm -*',
      'npm exec',
      'npm exec -*',
      'npm x',
      'npm x -*',
      'bunx',
      'bunx -*',
      'bun x',
      'bun x -*',
      'pnpm',
      'pnpm -*',
      'pnpm recursive*',
      'pnpm exec',
      'pnpm exec -*',
      'pnpm dlx',
      'pnpm dlx -*',
      'yarn',
      'yarn -*',
      'yarn dlx',
      'yarn dlx -*',
      'yarn workspace*',
    ],
    ['vercel*', 'wrangler*deploy*', 'firebase*deploy*'],
  ),
].map((pattern) => 'Bash(' + pattern + ')');

const AUTHORIZED = {
  write:
    '以下是使用者授權的上限，不是額外授權。只能做角色與本輪簡報允許、而且這次工作必要的事，簡報限定檔案時以簡報為準。在這個前提下，可以讀取工作需要的檔案，在工作目錄與系統暫存目錄內新增、修改或刪除檔案，執行本機的開發與測試指令，包含測試需要的本機連接埠。',
  read_only:
    '這是唯讀角色。以下是使用者授權的上限，不是額外授權。只能做角色與本輪簡報允許、而且這次工作必要的事：讀取工作需要的檔案，執行不會改動工作目錄的本機檢查。角色與簡報允許執行測試，而且測試需要寫入系統暫存目錄或開本機連接埠時，才可以要求提高權限，由使用者核准。提高權限後的指令同樣不得改動工作目錄。',
} satisfies Record<Access, string>;

const NOT_AUTHORIZED =
  '其他動作都沒有授權，包括：在上述範圍以外新增、修改或刪除檔案、直接修改工作目錄的 .git、修改簡報沒有明確要求的 CLI 設定與 hook（例如 .codex、.claude）、在這個專案提交（git commit）、推送到遠端（git push）、建立或合併 PR、在 PR 或 issue 留言、發佈套件或映像、部署、讀取或變更雲端資源與機密、連線到不是本機的資料庫、簡報沒有明確要求的外部網路連線，以及清除或重設工作目錄中未提交的變更（例如 git reset --hard、git clean、git restore）。不要執行，也不要為這些動作要求提高權限，審核時不得代為同意。確實需要時停下來，回報 needs_decision。';

/** Codex 無法在單次執行帶入一定要問的規則，只能寫明授權的上限，讓 Worker 與審核 agent 有依據。 */
export function authorizationScope(access: Access) {
  return AUTHORIZED[access] + NOT_AUTHORIZED;
}
