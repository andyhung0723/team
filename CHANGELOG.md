# Changelog

Changes you would notice when using Team. Before 1.0, any release may change settings, records or command output. Anything you have to act on is marked **Action needed**.

## Unreleased

- `list` shows the tasks of every account and project, and `show` the stages of one task, as versioned JSON for other programs. See `docs/progress.md`
- Stages the main conversation does itself now show up too. Reading a guide with `guide STAGE --task ID` records that the stage started
- **Action needed**: Worker terminals in Herdr are now labelled `owner=team` instead of `owner=control-plane`. If you use Team Monitor, run its `install.py` again before you dispatch anything. Until then it doesn't tell you when a new Worker waits for your approval. If you wrote your own Herdr mod or script that looks for the old label, make it accept both. Programs that use `src/executor` directly get the new label too
- **Action needed**: Team Monitor now gets its flows from `list` instead of judging the records itself, so it needs Node 24 or later. Run its `install.py` again. The flow page shows the last 7 days, including the stages the main conversation does itself
- `list` can show one conversation with `--conversation ID` and include every stage with `--stages`. Tasks also report their `tokenBudget`
- `SKILL.md` is less than half its former length. The rules for delegation, start-to-finish tasks and settings moved to `skills/team/references/` and are read only when needed
- The stage guide now says that understanding a project is delegated, as `route` and the Claude Code hook already did. Picking up earlier work stays in the main conversation

## 0.1.0 - 2026-12-28

First public version.

- Levels and stages for development work, with one guide per stage used by the main conversation and by Workers
- Delegation to Claude Code, Codex and `agy` through Herdr, with fallback models for the tools you don't have
- Start-to-finish tasks with enforced order, approval stops and limited automatic fixes
- Settings per account, per shared project and per personal project for models, tools, skills and report language
- Optional Claude Code hook for automatic routing
- Optional Team Monitor panel for Herdr

Released with macOS 27.0, Node 24.24, Herdr 0.1.21, Claude Code 2.1.358 and Codex 0.180.0. Other versions may work but have not been tried.
