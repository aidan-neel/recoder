# Sunsetting Recoder

Recoder has been merged into **[Scuttle](https://github.com/aidan-neel/scuttle)** and is no longer developed as a standalone product.

## Why

Maintaining a separate server, provider catalog, forge integration, and desktop/web shell for code reviews duplicated infrastructure that Scuttle already provides natively. Merging Recoder into Scuttle gives you:

- **One provider & model stack** — reuse the providers, models, and effort settings already configured in Scuttle (Claude, Codex, Antigravity, OpenCode, and more).
- **Native Reviews workspace (`/reviews`)** — run Spark, Flash, and Deep reviews against pull requests, branches, or uncommitted changes, inspect findings inline against diffs, and follow up in review chat.
- **Built-in Auto-Review (`Settings → Reviews`)** — turn auto-review on once to watch pull requests (on open, new commits, or `@scuttle` / `@recoder` mentions) or agent turns, and optionally post verified findings straight to GitHub.

## Migrating from Recoder to Scuttle

1. **Install or update Scuttle** from [aidan-neel/scuttle](https://github.com/aidan-neel/scuttle).
2. **Keep your repository guidelines as-is** — Scuttle automatically discovers `SCUTTLE_REVIEW.md`, `RECODER.md`, and `.recoder/REVIEW.md` with the same precedence over `AGENTS.md` / `CLAUDE.md`.
3. **Configure Auto-Review** in Scuttle under **Settings → Reviews** (or directly from the **Turn Auto-Review On** banner on the **Reviews** page):
   - Choose your default mode (`Spark`, `Flash`, or `Deep`) and Review / Verifier models.
   - `@recoder` mentions remain supported alongside `@scuttle`.
4. **Stop standalone Recoder watchers** once Scuttle's Auto-Review is enabled so pull requests are not reviewed twice.
