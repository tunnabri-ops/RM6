# RM6 — learning memory skill

Use RM6 to give an AI agent a persistent memory that strengthens with use,
decays when unused, and supersedes facts when they change. Local-first:
one JSON store file, no network, no API keys.

## When to use

- **Recall before answering** anything that might depend on prior context:
  user preferences, project facts, procedures, past decisions.
- **Remember** durable facts, preferences, procedures, and decisions as soon
  as the user states them — especially when they say "remember…".
- **Learn** after a conversation by feeding the transcript through
  `rm6 learn` / `rm6_learn`; it extracts only explicit statements.
- **Feedback after use**: mark memories that helped `useful` and memories
  that turned out wrong `wrong`, so the store keeps learning.
- **Consolidate** periodically (e.g. end of session) to merge duplicates
  and archive decayed memories.

## Commands

```sh
node src/cli.js add "User prefers concise answers" --type preference --tags style
node src/cli.js add "The project uses SQLite" --subject project.stack
node src/cli.js recall "how should I answer?" --budget 256
node src/cli.js learn transcript.txt
node src/cli.js feedback <id> useful
node src/cli.js consolidate
node src/cli.js stats
```

Or via MCP tools: `rm6_remember`, `rm6_recall`, `rm6_learn`, `rm6_stats`
(server: `node src/mcp.js`, store path in `$RM6_STORE`).

## Rules

1. **Never store secrets.** RM6 redacts common credential shapes as a safety
   net, but do not deliberately remember API keys, tokens, or passwords.
2. **Recall before answering**, with a token budget that fits the prompt;
   paste the returned pack, do not dump the whole store.
3. **Use subject keys for changing facts** (`project.stack`, `user.name`)
   so the old value is superseded as history instead of competing.
4. **Give feedback after use** — useful memories should get stronger,
   wrong ones should fade into quarantine.
5. **One memory, one claim.** Short, self-contained statements recall and
   decay better than paragraphs.
6. Types: `fact` (durable truth), `preference` (user likes/dislikes),
   `procedure` (how to do something), `episode` (something that happened —
   decays fastest).
