# Security

tara-agent lets a dashboard and scheduled prompts make Claude act on a machine, so security reports matter.

## Report a problem

Please don't open a public issue. Use **Report a vulnerability** on the repository's [Security tab](https://github.com/abhijeet-maharana/tara-agent/security) (GitHub private reporting). Include the version or commit, your setup (single user or split users, Linux or macOS) and the steps to reproduce.

This is a one-person project: replies are best effort, usually within a week.

## Scope

- A way for a Claude run to approve its own drafts, read the dashboard tokens or reach root.
- A way past the dashboard's token, unlock cookie or host checks.
- Secrets leaking into a run's environment, transcripts or logs.

The threat model is in [`docs/security.md`](docs/security.md). Supported version: the latest commit on `main`.
