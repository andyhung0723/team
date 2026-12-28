# Security policy

## Supported versions

Fixes go to `main` and the next release. Older releases are not patched.

## Report a problem

Report it privately: open the repo's [Security tab](https://github.com/andyhung0723/team/security) and choose **Report a vulnerability**. Please don't open a public issue. English and Traditional Chinese are both fine.

Say which commit you used, how to reproduce it and what an attacker gains. Leave out credentials, session IDs, account names and private code. One person maintains this project, so there is no guaranteed response time.

## What counts

Team starts other CLIs with your accounts, so these are security problems:

- Cloning or opening someone else's repo, including its `.team/config.json` and project skills, runs commands, loosens permissions or lets a Worker read files outside the project
- A read-only role changes files without your approval
- API keys or the session of the main conversation reach a Worker
- Text in a brief, a path or a setting is run as a shell command
- Records, briefs or panel data can be read by other users of the machine

## Known limits

These are documented and not treated as vulnerabilities. Better ideas are welcome as normal issues:

- Workers are not sandboxed by Team. The real limits come from each CLI's own permission settings
- The rules that ask before a push, a deployment or a database client match the text of a command, so another way of writing it can slip through
- Codex has no such rules. Its limits are only written in the brief
- The program can't tell whether you or the main conversation approved a step

See [Permissions and data](README.md#permissions-and-data) for the details.
