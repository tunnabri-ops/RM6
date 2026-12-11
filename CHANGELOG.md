# Changelog

## 1.0.0 — 2026-12-11

First release.

- Core learning memory engine (`src/rm6.js`, Node + browser, zero dependencies):
  remember with secret redaction and near-duplicate merging, subject-based
  supersede with history, per-type decay half-lives, reinforcement from
  recalls and feedback, BM25-style recall packed into a token budget,
  pattern-based learning from transcripts, consolidation, stats, and
  JSON/Markdown import/export.
- CLI (`src/cli.js`): init, add, recall, learn, list, feedback, forget,
  consolidate, export, import, stats, demo, and `serve` (web studio + JSON API).
- MCP stdio server (`src/mcp.js`): `rm6_remember`, `rm6_recall`,
  `rm6_learn`, `rm6_stats`.
- Web studio (`web/index.html`): localStorage-backed UI with strength bars,
  budget-slider recall, transcript learning, and Markdown export.
- 27 automated tests (`node --test`), runnable example, agent `SKILL.md`.
