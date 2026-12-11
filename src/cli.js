#!/usr/bin/env node
/*
 * RM6 command line interface.
 * Store file: --store <path>, else $RM6_STORE, else ./.rm6.json
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const RM6 = require('./rm6');

const HELP = `RM6 — local-first learning memory for AI agents (v${RM6.VERSION})

Usage: rm6 <command> [args] [--store <path>]

Commands:
  init                          Create an empty store file
  add "text"                    Remember something
      [--type fact|preference|procedure|episode]
      [--tags a,b] [--subject key] [--importance 0..1]
  recall "query"                Recall memories packed into a token budget
      [--budget N] [--limit N] [--type t]
  learn <file>                  Extract memories from a transcript file
  list [--type t] [--status s]  List memories
  feedback <id> useful|wrong    Reinforce or penalise a memory
  forget <id>                   Delete a memory permanently
  consolidate                   Merge duplicates, archive decayed memories
  export [--md] [--out file]    Export as JSON (default) or Markdown
  import <file>                 Replace the store from an exported JSON file
  stats                         Counts, average strength, top tags
  demo                          In-memory demo: remember, learn, recall
  serve [--port N]              Web studio + JSON API (default port 4747)
  help                          Show this help

Store file: --store <path>, else $RM6_STORE, else ./.rm6.json
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function storePath(flags) {
  return flags.store || process.env.RM6_STORE || path.join(process.cwd(), '.rm6.json');
}

function loadStore(flags) {
  const file = storePath(flags);
  if (!fs.existsSync(file)) return RM6.createStore();
  return RM6.importJSON(fs.readFileSync(file, 'utf8'));
}

function saveStore(flags, store) {
  fs.writeFileSync(storePath(flags), RM6.exportJSON(store) + '\n');
}

function fail(message) {
  console.error('rm6: ' + message);
  process.exit(1);
}

function printMemory(m) {
  const pct = Math.round(RM6.strength(m) * 100);
  console.log(`${m.id}  [${m.type}/${m.status}] strength ${pct}%  ${m.text}`);
}

const commands = {
  init(flags) {
    const file = storePath(flags);
    if (fs.existsSync(file)) fail(`store already exists: ${file}`);
    saveStore(flags, RM6.createStore());
    console.log(`Created empty RM6 store at ${file}`);
  },

  add(flags, args) {
    const text = args.join(' ');
    if (!text) fail('add needs the memory text, e.g. rm6 add "User prefers dark mode"');
    const store = loadStore(flags);
    const result = RM6.remember(store, text, {
      type: flags.type,
      tags: flags.tags,
      subject: flags.subject,
      importance: flags.importance === undefined ? undefined : Number(flags.importance)
    });
    saveStore(flags, store);
    if (result.redacted) console.log('Note: secret-looking text was redacted before storing.');
    console.log(result.merged ? 'Merged into existing memory:' : 'Remembered:');
    printMemory(result.memory);
  },

  recall(flags, args) {
    const query = args.join(' ');
    const store = loadStore(flags);
    const out = RM6.recall(store, query, {
      budgetTokens: flags.budget === undefined ? undefined : Number(flags.budget),
      limit: flags.limit === undefined ? undefined : Number(flags.limit),
      type: flags.type
    });
    saveStore(flags, store); // persist recall counts
    console.log(out.pack);
    console.log(`\n(${out.results.length} memories, ~${out.tokensUsed} tokens)`);
  },

  learn(flags, args) {
    const file = args[0];
    if (!file) fail('learn needs a transcript file, e.g. rm6 learn chat.txt');
    if (!fs.existsSync(file)) fail(`file not found: ${file}`);
    const store = loadStore(flags);
    const added = RM6.learn(store, fs.readFileSync(file, 'utf8'));
    saveStore(flags, store);
    console.log(`Learned ${added.length} new memor${added.length === 1 ? 'y' : 'ies'}:`);
    added.forEach(printMemory);
  },

  list(flags) {
    const store = loadStore(flags);
    const items = RM6.list(store, { type: flags.type, status: flags.status });
    if (!items.length) {
      console.log('(no memories)');
      return;
    }
    items.forEach(printMemory);
  },

  feedback(flags, args) {
    const [id, verdict] = args;
    if (!id || !verdict) fail('usage: rm6 feedback <id> useful|wrong');
    const store = loadStore(flags);
    const memory = RM6.feedback(store, id, verdict);
    saveStore(flags, store);
    printMemory(memory);
  },

  forget(flags, args) {
    const id = args[0];
    if (!id) fail('usage: rm6 forget <id>');
    const store = loadStore(flags);
    if (!RM6.forget(store, id)) fail(`no memory with id ${id}`);
    saveStore(flags, store);
    console.log(`Forgot ${id}`);
  },

  consolidate(flags) {
    const store = loadStore(flags);
    const report = RM6.consolidate(store);
    saveStore(flags, store);
    console.log(`Merged ${report.merged}, archived ${report.archived}, ` +
      `${report.active} active memories remain.`);
  },

  export(flags) {
    const store = loadStore(flags);
    const content = flags.md ? RM6.exportMarkdown(store) : RM6.exportJSON(store);
    if (flags.out) {
      fs.writeFileSync(flags.out, content + '\n');
      console.log(`Exported to ${flags.out}`);
    } else {
      console.log(content);
    }
  },

  import(flags, args) {
    const file = args[0];
    if (!file) fail('usage: rm6 import <file>');
    if (!fs.existsSync(file)) fail(`file not found: ${file}`);
    const store = RM6.importJSON(fs.readFileSync(file, 'utf8'));
    saveStore(flags, store);
    console.log(`Imported ${store.memories.length} memories into ${storePath(flags)}`);
  },

  stats(flags) {
    const store = loadStore(flags);
    const s = RM6.stats(store);
    console.log(`Total: ${s.total}  Active: ${s.active}  ` +
      `Avg strength: ${Math.round(s.avgStrength * 100)}%`);
    console.log('By type:   ' + Object.entries(s.byType)
      .map(([k, v]) => `${k}=${v}`).join(' '));
    console.log('By status: ' + Object.entries(s.byStatus)
      .map(([k, v]) => `${k}=${v}`).join(' '));
    if (s.topTags.length) {
      console.log('Top tags:  ' + s.topTags
        .map(t => `${t.tag}(${t.count})`).join(' '));
    }
  },

  demo() {
    const store = RM6.createStore();
    RM6.remember(store, 'The deploy pipeline runs on GitHub Actions', {
      type: 'fact', tags: ['ci', 'deploy'], importance: 0.8
    });
    RM6.remember(store, 'User prefers concise answers with code first', {
      type: 'preference', tags: ['style'], importance: 0.9
    });
    RM6.remember(store, 'Always run the test suite before tagging a release', {
      type: 'procedure', tags: ['release']
    });

    const learned = RM6.learn(store, [
      'My name is Alex',
      'I prefer TypeScript over JavaScript for new services',
      'We decided to ship the beta on Friday',
      'What should we do about caching?'
    ].join('\n'));
    console.log(`Learned ${learned.length} memories from a transcript ` +
      '(the question was skipped).');

    // A fact changes: the old stack memory is superseded, not deleted.
    RM6.remember(store, 'The project uses Postgres', { subject: 'project.stack' });
    RM6.remember(store, 'The project uses SQLite', { subject: 'project.stack' });

    const out = RM6.recall(store, 'how should answers and deploys work?', {
      budgetTokens: 200
    });
    console.log('\n' + out.pack);
    console.log(`\n(${out.results.length} memories, ~${out.tokensUsed} tokens)`);

    const s = RM6.stats(store);
    console.log(`\nStore: ${s.total} memories, ${s.active} active, ` +
      `${s.byStatus.superseded} superseded (kept as history).`);
  },

  serve(flags) {
    const port = flags.port === undefined ? 4747 : Number(flags.port);
    const root = path.join(__dirname, '..');
    const mime = { '.html': 'text/html', '.js': 'text/javascript' };

    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const sendJson = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (url.pathname.startsWith('/api/')) {
        const store = loadStore(flags);
        if (req.method === 'GET' && url.pathname === '/api/stats') {
          return sendJson(200, RM6.stats(store));
        }
        if (req.method === 'GET' && url.pathname === '/api/memories') {
          return sendJson(200, { memories: store.memories });
        }
        if (req.method === 'POST' &&
            (url.pathname === '/api/remember' || url.pathname === '/api/recall')) {
          let body = '';
          req.on('data', chunk => { body += chunk; });
          req.on('end', () => {
            try {
              const data = body ? JSON.parse(body) : {};
              if (url.pathname === '/api/remember') {
                const result = RM6.remember(store, data.text, data);
                saveStore(flags, store);
                sendJson(200, result);
              } else {
                const out = RM6.recall(store, data.query || '', data);
                saveStore(flags, store);
                sendJson(200, out);
              }
            } catch (err) {
              sendJson(400, { error: err.message });
            }
          });
          return;
        }
        return sendJson(404, { error: 'unknown API route' });
      }

      // Static files: the studio and the core library, nothing else.
      const rel = url.pathname === '/' ? 'web/index.html' : url.pathname.slice(1);
      const allowed = rel === 'web/index.html' || rel === 'src/rm6.js';
      const file = path.join(root, rel);
      if (!allowed || !fs.existsSync(file)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('not found');
      }
      res.writeHead(200, {
        'Content-Type': mime[path.extname(file)] || 'text/plain'
      });
      res.end(fs.readFileSync(file));
    });

    server.listen(port, () => {
      console.log(`RM6 studio at http://localhost:${port}/ ` +
        `(store: ${storePath(flags)})`);
    });
  }
};

function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const command = positional[0];
  const args = positional.slice(1);
  if (!command || command === 'help' || flags.help) {
    console.log(HELP);
    return;
  }
  const fn = commands[command];
  if (!fn) fail(`unknown command "${command}" — run "rm6 help"`);
  try {
    fn(flags, args);
  } catch (err) {
    fail(err.message);
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main };
