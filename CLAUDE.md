# Agent instructions

## Surface parity

A user-facing capability (data, tool, or action such as alerts) ships on every core Shumi surface (Shumi Web, Shumi API and its MCP transport, Shumi CLI, Shumi Telegram for data and alerts) in the same `X-Repo-Epic`, or the PR records an exemption. New data lands first as a typed `/api/cli` route with a manifest entry, then the CLI command, MCP tool and chat tool. The matrix, the exemptions and the full rule are in pxeodev/docs `systems/surface-parity.mdx`; update it in the same change.

## PR review & landing: done from the coinrotator repo

There is no CI reviewer. Review and land PRs in **this** repo from a Claude Code session opened in a local clone of `mayrsascha/coinrotator`, where the skills and the enforcing guard live:

- `/review-pr <n> --repo <this owner/repo>`: fresh-context review on your own Claude plan. It posts or updates one PR comment with the findings, stamped with the reviewed commit.
- `/land <owner/repo>#<n>`: refuses to land without a clean verdict for the current head, and runs `/review-pr` first if one is missing. No `--auto`, and no GitHub merge button.
- `/triage`: review and prioritize open PRs across all repos.

Full process: pxeodev/docs `ops/pr-review-and-landing.mdx`.
