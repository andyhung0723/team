# Team

[![CI](https://github.com/andyhung0723/team/actions/workflows/ci.yml/badge.svg)](https://github.com/andyhung0723/team/actions/workflows/ci.yml)

English | [繁體中文](README.zh-TW.md)

Team lets Claude Code, Codex and the Antigravity CLI (`agy`) split development work on one machine.

You make requests in the CLI you already use, and that conversation is in charge. It picks a level and the stages for the work, does the planning and implementation itself, and hands review and verification to a model that did not write the code. The process is a suggestion: add or drop a step in one sentence.

```mermaid
flowchart TB
  subgraph clarify["Clarify first, only when needed"]
    direction LR
    explore[Understand] ~~~ search[Search] ~~~ research[Research] ~~~ debug[Debug] ~~~ discuss[Discuss]
  end
  subgraph spec["Settle the spec"]
    direction LR
    plan[Plan] --> design[Design, draw] --> planReview[Plan review] --> approve([You approve])
  end
  subgraph build["Build it, then look for faults"]
    direction LR
    implement[Implement] --> review[Review] --> security[Security review] --> final[Final check] --> try([You try it])
    final -. must-fix goes back .-> implement
  end
  subgraph ship["Deliver"]
    direction LR
    merge[Archive spec, merge] --> golive([You say go live]) --> release[Release, recheck]
  end
  clarify --> spec --> build --> ship

  classDef maybe stroke-dasharray:4 3
  classDef stop fill:#ffe3dc,stroke:#c2412d,color:#5a1b10
  class explore,search,research,debug,discuss,design,planReview,security maybe
  class approve,try,golive stop
```

It stops and waits for you at the red steps. Dashed stages run only when they apply.

> [!NOTE]
> The skill, stage guides, command output, `docs/runtime.md`, `docs/progress.md` and the Team Monitor panel are in Traditional Chinese. This README and the files about contributing, security and changes are in English. You can make requests in English, and [Workers can report in any language](#the-language-workers-report-in).

## What you say, and what runs

| You say                                 | What happens                                                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Help me understand this project         | Understand, then report. Changes no files and starts no services                                     |
| Pick up where we left off               | Reads the branch, spec and PR, says how far it got, then returns to that step                        |
| Compare these two approaches            | Research, with one recommendation first. Moves to a discussion if the direction is still open        |
| This doesn't respond, find out why      | Debug, and stop at the cause. If you ask for a fix, it picks a level and writes a failing test first |
| Add a filter here                       | Usually Light: implement, review, final check. Merged only after you have tried it                   |
| Build this from the requirements        | Usually Standard: plan first, split it if it is too big, implement only after you approve            |
| Review this PR                          | Review. Lists problems, changes nothing                                                              |
| Have Team run this from start to finish | Every stage gets its own terminal and none can be skipped, see [Start to finish](#start-to-finish)   |

### Levels

Steps that always run:

- **Small fix**: Implement → Final check
- **Light**: Implement → Review → Final check
- **Standard**: Plan → You approve → Implement → Review → Final check
- **Full**: Plan → Plan review → You approve → Implement → Review → Security review → Final check

Other steps are added when they apply. For example, Standard work that handles external input also gets a security review. At every level, nothing is merged until you have seen the result. The [stage index](skills/team/stages/README.md) covers how to pick a level and when to add a step. Each stage has one guide, used both by the main conversation and by Workers. A skipped stage gets a one-line reason.

### What one OK covers

| You say             | It covers                                                                              | It still asks about                                                      |
| ------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Approved            | Commits and pushes on this branch, a draft PR, a local preview                         | A wider scope, or a branch that deploys when pushed                      |
| Put it on staging   | One deployment to the test environment                                                 | Deploying again, changing the test database                              |
| It works, accept it | Archiving the spec, merging once CI passes, removing this change's worktree and branch | Projects where merging deploys, or where someone else must approve       |
| Go live             | Deploying this version, including switching traffic                                    | Every write to a remote database and every permission change, one by one |

The full rules are in the [delivery guide](skills/team/stages/deliver.md). To change them, write your own rule in your `CLAUDE.md` or `AGENTS.md`, or in the project's `AGENTS.md`, for example "don't merge automatically after I accept". Your rule wins.

### Which skills each stage uses

The guides only describe how to work. Which skills to use is entirely up to your settings. This repo ships no other skills: with nothing set there are none, and the process still works.

You can add any skill installed in Claude Code or Codex, including those from plugins and the project's own `.claude/skills` and `.agents/skills`. Just say so: "always use code-review when reviewing", or "everyone on this project should read api-conventions when implementing". The matching commands:

```bash
node skills/team/scripts/team.ts config skills
node skills/team/scripts/team.ts config skills add review code-review
node skills/team/scripts/team.ts config skills add implement api-conventions --shared
node skills/team/scripts/team.ts config skills remove review code-review
node skills/team/scripts/team.ts config skills reset implement --shared
node skills/team/scripts/team.ts guide implement
```

`config skills` alone lists the skills of each stage, which layer added them and whether they are installed. `reset` clears one layer, so give it the same flags you used to add. `guide` prints the guide and the skills of one stage. With `--task ID` it also records that the stage started, so `list` and `show` include the stages done in the main conversation.

Stage names are the file names of the [stage guides](skills/team/stages/README.md): understanding a project is `explore`, the final check is `final-check`.

- The account, shared project (`--shared`) and personal project (`--project`) layers add up. A later layer can remove what an earlier one added.
- Each profile sees only its own settings and looks only in its own Claude and Codex folders. A missing skill gives a reminder and the work goes on.
- The main conversation and Workers get the same list, and the model decides from the descriptions which ones apply. Workers can only read them, and only the main conversation can use skills from plugins.

## Requirements

- Node 24 or later, and pnpm
- `hc` from [Herdr](https://herdr.dev/). Required, because Workers run in its terminals
- `claude` or `codex`, signed in. At least one of them. With both, plus `agy`, review and verification can more easily go to a different model. Say which ones you don't have, see [Which tools you have](#which-tools-you-have)

The stage guides also use the tools below. Without them the process still runs, and that step uses another method or states what was not verified:

- [OpenSpec](https://github.com/Fission-AI/OpenSpec) for specs. In a project without it, the spec goes in the issue or PR
- [The chrome-devtools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) to operate pages while debugging and in the final check. Add `--isolated` to get a clean browser each time, otherwise earlier logins stay
- context7 for official library docs

Team is used day to day on macOS. The automated tests run on Linux, but it has not been used there for real work.

## Install

```bash
git clone https://github.com/andyhung0723/team.git && cd team
pnpm install
mkdir -p ~/.claude/skills && ln -s "$PWD/skills/team" ~/.claude/skills/team
mkdir -p ~/.agents/skills && ln -s "$PWD/skills/team" ~/.agents/skills/team
node skills/team/scripts/team.ts doctor
```

The `~/.claude` line is for Claude Code and the `~/.agents` line is for Codex. Run only the ones you use. If you manage skills with [Loadout](https://github.com/andyhung0723/agent-loadout), register it in the Loadout manifest instead.

`doctor` lists the CLIs it found, the current account and where records are kept. It starts no model. Tools that are set but not installed appear under `missing`. Paste the line under `fix` to correct that.

### Automatic routing in Claude Code (optional)

With the hook installed, saying "help me understand this project" splits the work without typing `/team`.

```bash
sh scripts/team-hooks.sh print
```

This prints the settings for where the repo is. Merge `hooks` into `~/.claude/settings.json` and restart Claude Code. If Loadout manages your settings, preview with `plan` and install with `apply`.

Three things to know first:

- It blocks Claude Code's native `Agent` and `Task` in every project, in solo mode too. To undo that, see [Uninstall](#uninstall).
- It matches phrases, in English and Traditional Chinese. English examples: "explain this project", "why does the build fail", "where is parseDate used", "compare zod and valibot", "review this PR", and requests that start with "add", "fix", "implement" or "refactor". For anything else it reminds the conversation to use the team skill if this is development work. `/team` always works.
- If a settings file is broken, or `CLAUDE_CONFIG_DIR` matches no account, your message still goes through. Nothing is handed out that turn, and the main conversation tells you how to fix it. For account settings, see [Several accounts](#several-accounts).

### Follow the process every time (optional)

Without the hook, or in Codex, the model decides from the skill's description whether to use it. To follow the process every time, paste this into `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md`:

```markdown
# Development process

- For development work, first use the team skill to pick a level and its stages, and say them in one line. Read a stage's guide before starting that stage, in solo mode too.
- Delegate only through Team, never through native subagents.
```

## Update and uninstall

### Update

In the folder you cloned:

```bash
git pull && pnpm install
node skills/team/scripts/team.ts doctor
```

If you use the panel, install it again too, because it is a copy:

```bash
python3 integrations/team-monitor/install.py
```

Let running Workers finish first. The skill is a link into this folder, so the new version applies to every project at once, and conversations that are already open may still follow the old text. The hook needs a new `print` only if you moved the folder.

`main` is the newest version. To stay on a release, check out its tag, for example `git checkout v0.1.0`. What changed is in the [changelog](CHANGELOG.md).

### Uninstall

1. **Hook, first:** in `~/.claude/settings.json`, delete the three entries under `hooks` whose command contains `claude-hook.ts`, then restart Claude Code. Native `Agent` and `Task` stay blocked in every project until you do. If Loadout installed it, remove `team-claude` and `team-native-guard` from the manifest instead.
2. **Your own rules:** delete the "Development process" section if you pasted it into `CLAUDE.md` or `AGENTS.md`.
3. **Panel and links:** run these in the folder you cloned. Skip the first line if you never installed the panel. `rm` removes only the links.

   ```bash
   python3 integrations/team-monitor/install.py --remove
   rm -f ~/.claude/skills/team ~/.agents/skills/team
   ```

4. **Settings and records:** these stay until you delete them. The first one holds your briefs, reports and session IDs.
   - `~/.local/share/claude-team`
   - `~/.config/claude-team`
   - `~/.cache/team-monitor` and `~/.config/herdr-app/backups/team-monitor-*`, plus the lines you added to your statusLine script for the panel
5. **Worktrees:** tasks started with `begin --worktree` leave theirs in `.worktrees` next to the project. Check `git worktree list` in each project before you remove any.

Then delete the folder you cloned. With several accounts, repeat steps 1 and 2 and remove the link in each account's folder.

## Use

In Claude Code:

| Type                                                      | Result                                                            |
| --------------------------------------------------------- | ----------------------------------------------------------------- |
| `/team discuss member permissions, don't change code yet` | Clarifies the requirements, touches no files                      |
| `/team implement CSV export`                              | Picks a level and builds it, handing out only the checking stages |
| `/team run CSV export from start to finish`               | Hands out every stage                                             |
| `/team solo understand this project first`                | The current conversation does this one itself                     |
| `/team solo`, `/team auto`                                | From now on this conversation works alone, or splits work again   |
| `/team use carbon high for review, in this project only`  | Changes the model of one role                                     |
| `/team last-route`                                        | Shows how the last request was split                              |

You can also preview from the CLI. This starts no model:

```bash
node skills/team/scripts/team.ts route auto --signal sensitive
node skills/team/scripts/team.ts config show
```

The rules start in [SKILL.md](skills/team/SKILL.md). Less common ones are in separate files for [delegation](skills/team/references/dispatch.md), [start-to-finish tasks](skills/team/references/begin.md) and [settings](skills/team/references/settings.md), which the model reads only when it needs them. Permissions, time limits and troubleshooting are in the [runtime details](docs/runtime.md).

### Start to finish

Asking Team to run something from start to finish creates a task with `begin` and hands out every stage. It follows the same definition as everyday work ([flow.ts](skills/team/scripts/flow.ts)). The difference is that the program enforces the order, so no step can be skipped. Small fixes don't use it.

- **Add or drop steps:** `begin --with security`, `--without e2e`. Implementation can't be removed. The implementing model writes its tests first. For extra tests, hand out `test` separately.
- **Your approval:** Standard and Full stop after planning, and implementation starts once you approve.
- **Sent back for fixes:** Review, security review and the final check share two automatic rounds of fixes, and plan review has one. If it still doesn't pass, Team stops and you choose another round or accept the difference. The final check sends work back only when an item on the approval page fails. Other problems found while exploring are listed for you to decide.
- **If the dispatching program dies:** `continue` picks up the same run, see the [runtime details](docs/runtime.md#停下來之後怎麼接).

### Which tools you have

Team assumes you have all of `claude`, `codex` and `agy`. If one is missing, say so once, and every role picks from what you have:

```bash
node skills/team/scripts/team.ts config tools claude
node skills/team/scripts/team.ts config tools claude codex
node skills/team/scripts/team.ts config tools reset
```

List every tool you have. The first line is for having only Claude, and `reset` goes back to all three.

You need at least one of `claude` and `codex`, because `agy` is read-only. Only two things become unavailable: without Codex there is no drawing, and with only Codex the main conversation handles discussions. Claude Workers have no browser, so without Codex the main conversation operates the pages in the final check.

### Default models

From left to right, the first one you have is used:

| Role                           | Normal                                                       | Complex                                                           |
| ------------------------------ | ------------------------------------------------------------ | ----------------------------------------------------------------- |
| Understand                     | neon high → sol medium → sonnet medium                       | Same, plus one search                                             |
| Search                         | sol medium → sonnet medium → neon high                       | Same, two at once                                                 |
| Research, Debug, Discuss, Plan | neon high → opus high → astra high                           | fable xhigh → astra xhigh → neon xhigh                            |
| Plan review                    | neon high → astra high → fable high → sol high → opus high   | neon xhigh → astra xhigh → opus xhigh → sol xhigh → fable xhigh   |
| Design                         | opus high → astra high                                       | Same                                                              |
| Implement                      | opus medium → astra medium                                   | Same                                                              |
| Draw                           | astra medium                                                 | Same                                                              |
| Test                           | sol medium → sonnet medium                                   | Same                                                              |
| Final check                    | sol medium → sonnet medium → astra medium → opus medium      | Same                                                              |
| Review                         | astra high → neon high → fable high → sol high → opus high   | astra xhigh → neon xhigh → fable xhigh → sol xhigh → opus xhigh   |
| Security review                | carbon high → astra high → fable high → sol high → opus high | carbon xhigh → astra xhigh → fable xhigh → sol xhigh → opus xhigh |

Checking roles skip the model they are checking: plan review skips the one that planned, and review, security review and the final check skip the one that implemented. So with all three tools, a normal plan review uses astra. This order has not been benchmarked for quality. Change it to whatever you prefer.

### Use the models you prefer

Just say so, for example "use carbon for reviews in this project, for everyone". The matching commands:

```bash
node skills/team/scripts/team.ts config set review carbon high
node skills/team/scripts/team.ts config set review carbon high --project
node skills/team/scripts/team.ts config set review carbon high --shared
node skills/team/scripts/team.ts config reset review
node skills/team/scripts/team.ts config models set mini codex gpt-6.3-mini
node skills/team/scripts/team.ts config show
```

- **Scope:** without a flag it applies to this account. `--project` is this project and only you, `--shared` is this project and everyone.
- **Undo:** `config reset`, with the same flags you used to set it.
- **Check:** `config show` lists what each role uses and which layer decided it.

`config models set` adds an alias, or changes the model of a built-in one. An alias is up to 6 lowercase letters and digits. The built-in ones are in [models.ts](skills/team/scripts/models.ts). A model you choose yourself is not subject to the skipping above, except that a plan can't be reviewed by the model that wrote it.

Later layers win:

1. Built-in defaults
2. Account
3. Shared project: `.team/config.json` in the repo
4. Personal project: only on this machine, keyed by the folder you run in
5. This run: `--model` and `--effort`

`.team/config.json` is committed with the repo, so clones, worktrees and subfolders all read it. It accepts only the models of roles and the skill names of stages. Any other field, or a file path, stops the run before anything is handed out, so that cloning a repo can't loosen your permissions or run commands:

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

If it names a model you don't have, that entry is skipped and listed under `skipped`. Your account setting is used instead, or the built-in default if you have none.

### The language Workers report in

By default, Workers use the language of the task brief. To fix it:

```bash
node skills/team/scripts/team.ts config language "繁體中文（台灣）"
node skills/team/scripts/team.ts config language English --project
node skills/team/scripts/team.ts config language reset
```

Without a flag it applies to this account, and `--project` is this project and only you. To undo, use `reset` with the same flags.

This only affects what Workers report. The language of the main conversation follows your Claude Code or Codex settings. The stage guides and command output are only in Traditional Chinese for now.

## Several accounts

With a single account kept in `~/.claude` and `~/.codex` there is nothing to set. Its profile is called `default`.

If you have more than one, or keep them elsewhere, create `~/.config/claude-team/accounts.json`. Once it exists, only the accounts in it count:

```json
{
  "default": { "claude": "~/.claude", "codex": "~/.codex" },
  "client-a": {
    "claude": "~/accounts/a/claude",
    "codex": "~/accounts/a/codex",
    "label": "Client A"
  }
}
```

The names are up to you. If you have already been using Team, keep `default` for the original account so its settings and records still match. `label` is the name shown in [Team Monitor](integrations/team-monitor/README.md). Without it, the profile name is shown.

Team recognizes the account from `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. Workers use the same account, and settings and records are kept apart. Tools, model aliases, role models, skills per stage and the report language are all set per profile.

`agy` has no separate accounts and is shared by all profiles.

## Permissions and data

- **Works in the current directory by default:** for isolation, create the task with `begin --worktree`, and Workers use a separate git worktree. Team never merges or cleans up by itself. The main conversation does that after you accept the result, see the [runtime details](docs/runtime.md#在-worktree-裡工作).
- **Approves ordinary actions automatically by default:** in interactive mode, Claude roles that can write use auto mode, where Claude's classifier decides. For Codex roles that can write, a separate review agent decides. To approve each action yourself, run `config approval manual`, or add `--approval manual` to a run. Approvals happen in Herdr, and Team never presses the key for you. Use `--runtime headless` only for unattended runs.
- **Read-only Codex roles always ask you:** when a role such as review or investigation asks to leave the sandbox, it asks to stop being read-only. `config approval` and `--approval` therefore don't apply.
- **Common remote or irreversible actions still ask:** Team gives writing Claude roles rules for the usual forms of `git push`, git commands that discard uncommitted changes (such as `git reset --hard`, `git clean` and `git restore`), creating or merging PRs, publishing, deploying, cloud tools such as `gcloud` and `aws`, and database clients. The rules match the text of a command, so another way of writing it can slip through. Codex has no such rules. Its limits are only written in the brief and startup message, and it has to stop by itself, so this is not a guarantee. For what is covered and what slips through, see the [runtime details](docs/runtime.md#核准方式).
- **Auto mode may be unavailable:** the plan, the organization and the model all have to support it. What happens when they don't is not confirmed yet. If a writing Claude role fails to start, try `manual` first.
- **Terminals close when done:** those that need a decision, failed, hold a discussion, or that you took over stay open. To keep one for a follow-up, add `--keep`, see the [runtime details](docs/runtime.md#互動終端機何時關閉).
- **Roles are read-only or can write:** planning, investigation and review are read-only. `agy` can only take read-only roles.
- **Workers don't commit, push or deploy by themselves:** this is an instruction in the brief, not a sandbox. The real limits come from each CLI's permission settings.
- **Records stay on your machine:** briefs, raw output, reports and session IDs are kept in `~/.local/share/claude-team` and are never deleted automatically. Don't put credentials in a brief.

## Known limits

- The main conversation issues the approve and accept commands. The program can't tell whether you said so.
- `verify` works only for tasks started with `begin`, and checks only the record of the process, not the working tree. If the code changes after review, verify it again yourself.
- The hook recognizes only `/team solo` and `/team auto` in that form. If you say "do it yourself from now on", the main conversation switches by following SKILL.md.
- In interactive mode, Codex and `agy` reports are read from their local conversation records, which can break if the format changes.
- If `begin --worktree` is interrupted halfway, remove the leftover worktree and branch yourself, then run it again, see [troubleshooting](docs/runtime.md#排查).

## Layout

| Path                        | Contents                                                            |
| --------------------------- | ------------------------------------------------------------------- |
| `skills/team`               | The skill, CLI, routing and process gates                           |
| `skills/team/stages`        | Levels, stages and how to do each stage                             |
| `skills/team/references`    | Rules for delegation, start-to-finish tasks and settings            |
| `skills/team/templates`     | The approval page template                                          |
| `src/executor`              | Execution layer: starts each CLI, reads events, decides the result  |
| `src/workspace`             | Creates worktrees, copies files and prepares the environment        |
| `docs/runtime.md`           | Permissions, time limits, process gates and troubleshooting         |
| `docs/progress.md`          | How other programs read the progress of tasks                       |
| `scripts/team-hooks.sh`     | Prints or installs the Claude Code hook                             |
| `integrations/team-monitor` | Herdr panel for the process, usage, environment and quota, optional |

Other programs can read the progress of every task with `list` and `show`, see the [progress interface](docs/progress.md).

Other projects can use the execution layer alone, for example `import { AgentRunner } from 'team/executor/agent-runner.ts'`. Install it with `link:`. Node does not run TypeScript inside `node_modules`, so installing from git or a registry does not work for now.

## Development

```bash
pnpm typecheck
pnpm exec prettier --check .
pnpm test
(cd integrations/team-monitor && python3 -B -m unittest discover -s tests && node --test tests/view.test.mjs)
```

The tests use fake CLIs and spend no model quota. If `hc` is installed, a few of them open real terminals and remove them afterwards.

GitHub Actions runs the same checks on every push to `main` and every PR, and scans the whole git history with gitleaks.

This repo holds only the process and the delegation. Skills for a particular tool, language or company don't belong here. Install and set those up yourself.

To report a problem or send a change, see [Contributing](CONTRIBUTING.md). Report security problems privately, as described in the [security policy](SECURITY.md).

## License

[MIT](LICENSE)
