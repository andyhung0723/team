# Contributing

Issues and pull requests are welcome, in English or Traditional Chinese. For anything larger than a small fix, open an issue first so we can agree on the direction. Report security problems [privately](SECURITY.md).

## Report a problem

Include:

- What you typed, what you expected and what happened
- The version: `git log -1 --format=%h` in the folder you cloned
- Your operating system, and the versions of Node, Herdr and the CLI involved

Before you post, remove session IDs, account names, company names and local paths. `doctor` and `config show` print paths. Don't attach files from `~/.local/share/claude-team`, because they contain your briefs and the reports on your code.

## Set up

You need Node 24 or later, pnpm and Python 3.9 or later. Then run `pnpm install`, and the same checks as CI:

```bash
pnpm typecheck
pnpm exec prettier --check .
pnpm test
(cd integrations/team-monitor && python3 -B -m unittest discover -s tests && node --test tests/view.test.mjs)
```

The tests use fake CLIs, so you need no accounts and spend no quota. If `hc` is installed, a few of them open real terminals and remove them afterwards. Python is formatted with [Black](https://github.com/psf/black).

## What fits here

- **Useful to anyone.** Something only one company, person or stack needs becomes a setting, not part of the repo.
- **Skills stay out.** This repo holds the process and the delegation. Users choose their own skills.
- **`src/executor` stands alone.** It must not import from `skills/`, because other projects use it directly.

## Before you open a pull request

- Write a failing test first, starting from what a user would run.
- Use made-up test data. No real session IDs, accounts, company names or local paths.
- Changing steps or default models means changing `skills/team/stages/README.md`, `README.md` and `README.zh-TW.md` together. A test fails if they differ. If you can't write one of the languages, say so in the pull request.
- Keep each stage guide under 3,000 characters.
- Add a line to [CHANGELOG.md](CHANGELOG.md) if users will notice the change.

By contributing, you agree that your work is released under the [MIT License](LICENSE).
