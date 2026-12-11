# RM6

**A local-first learning memory engine for AI agents.** Memories get stronger
when they are recalled and marked useful, decay when they sit unused, are
superseded — not deleted — when facts change, and recall packs the best
matches into a token budget ready to drop into a prompt.

Zero dependencies. Runs in Node.js (>= 18) and in the browser. Your memories
live in one JSON file you own (or in `localStorage` in the web studio) —
nothing is sent anywhere.

## Why

Most agent "memory" is a flat list that only grows: stale facts compete with
fresh ones, duplicates pile up, and recall dumps everything into the context
window. RM6 treats memory as something that *learns*:

- **Reinforcement** — recalled and useful memories gain strength and survive.
- **Decay** — unused memories fade, fast for episodes, slowly for preferences.
- **Supersede** — when a fact changes, the old value is kept as history and
  linked to the new one, so recall returns the current truth.
- **Budgeted recall** — BM25-style relevance plus strength, packed into a
  token budget instead of flooding the prompt.
- **Safe by default** — secret-looking text (API keys, tokens, passwords) is
  redacted before storage, and learning skips it entirely.

## Quick start

```sh
git clone https://github.com/tunnabri-ops/RM6.git
cd RM6
node src/cli.js demo     # in-memory demo: remember, learn, recall
node src/cli.js serve    # web studio at http://localhost:4747
npm test                 # 27 tests, no install needed
```

## CLI

The store file is `--store <path>`, else `$RM6_STORE`, else `./.rm6.json`.

| Command | What it does |
| --- | --- |
| `rm6 init` | Create an empty store file |
| `rm6 add "text" [--type t] [--tags a,b] [--subject key] [--importance 0..1]` | Remember something (near-duplicates merge) |
| `rm6 recall "query" [--budget N] [--limit N] [--type t]` | Recall packed into a token budget |
| `rm6 learn <file>` | Extract memories from a transcript file |
| `rm6 list [--type t] [--status s]` | List memories with strength |
| `rm6 feedback <id> useful\|wrong` | Reinforce or penalise a memory |
| `rm6 forget <id>` | Delete a memory permanently |
| `rm6 consolidate` | Merge duplicates, archive decayed memories |
| `rm6 export [--md] [--out file]` | Export JSON or Markdown |
| `rm6 import <file>` | Replace the store from an exported JSON file |
| `rm6 stats` | Counts, average strength, top tags |
| `rm6 demo` | Self-contained demo, no store file touched |
| `rm6 serve [--port N]` | Web studio + JSON API |

Memory types: `fact`, `preference`, `procedure`, `episode`.
Statuses: `active`, `superseded`, `archived`, `quarantined`.

## Library

The same core (`src/rm6.js`) works in Node and the browser:

```js
const RM6 = require('./src/rm6');

const store = RM6.createStore();
RM6.remember(store, 'User prefers concise answers with code first',
  { type: 'preference', importance: 0.9 });
RM6.remember(store, 'The project uses SQLite', { subject: 'project.stack' });

// Learn from a transcript — only matched patterns, questions skipped.
RM6.learn(store, 'My name is Alex\nWe decided to ship on Friday');

// Recall before answering, packed into ~256 tokens.
const { pack, results, tokensUsed } =
  RM6.recall(store, 'how should I answer?', { budgetTokens: 256 });
console.log(pack);

// Close the loop: what helped gets stronger, what was wrong fades out.
RM6.feedback(store, results[0].memory.id, 'useful');
RM6.consolidate(store);
```

Full API: `createStore`, `remember`, `recall`, `learn`, `feedback`,
`consolidate`, `forget`, `list`/`search`, `stats`, `strength`,
`exportJSON`/`importJSON`, `exportMarkdown`, `estimateTokens`, `tokenize`.

## MCP server

RM6 ships an MCP stdio server with four tools — `rm6_remember`,
`rm6_recall`, `rm6_learn`, `rm6_stats` — so any MCP-capable agent can use it:

```json
{
  "mcpServers": {
    "rm6": {
      "command": "node",
      "args": ["/path/to/RM6/src/mcp.js"],
      "env": { "RM6_STORE": "/path/to/.rm6.json" }
    }
  }
}
```

## How learning works

- **Strength** (0–1) combines importance and confidence, faded by an age
  decay with a per-type half-life (episode 7 days, procedure 90, fact 180,
  preference 365), plus reinforcement from recalls and `useful` feedback,
  minus a penalty for `wrong` feedback. It is deterministic for a given time.
- **Recall** scores active memories with BM25-style lexical relevance plus
  strength and importance, then packs the best into your token budget,
  skipping items that do not fit. Being recalled refreshes a memory.
- **Supersede**: remembering with a `subject` key (e.g. `project.stack`)
  retires the previous active value for that key as history.
- **Feedback**: `wrong` twice (or confidence below 0.2) quarantines a
  memory — it stops being recalled but stays inspectable.
- **Consolidate** merges near-duplicates (token Jaccard ≥ 0.85) and archives
  memories that decayed below a strength threshold without ever being used.
- **Learn** extracts candidates from transcript lines using explicit patterns
  ("remember that…", "I prefer…", "my name is…", "we decided…",
  "always/never…"). It stores only what a pattern matches.

## Web studio

`node src/cli.js serve` opens a self-contained studio: add memories, recall
with a budget slider and see scores and strength bars, learn from a pasted
transcript, mark memories useful/wrong, consolidate, and export Markdown.
The studio keeps its own copy in `localStorage`; the server also exposes a
small JSON API (`GET /api/stats`, `GET /api/memories`, `POST /api/remember`,
`POST /api/recall`) backed by the store file.

## Honest limits

- Recall is **lexical (BM25-style), not embeddings** — it matches words, not
  meaning. "Car" will not find "automobile" unless both words appear.
- Learning is **pattern-based, not an LLM** — it only extracts the sentence
  shapes listed above and never infers beyond them.
- The store is a **single JSON file, not a multi-writer database** — one
  process at a time; concurrent writers can overwrite each other.
- Token counts are **approximate** (~4 characters per token).
- Redaction catches common credential shapes; it is a safety net, not a
  guarantee. Never deliberately store secrets.

## Inspiration

Inspired by [hindsightai/hindsight](https://github.com/hindsightai/hindsight)
and its idea of agent memory that learns. RM6 is an independent, original
implementation — no code, name, or assets were copied.

## License

MIT — see [LICENSE](LICENSE).
