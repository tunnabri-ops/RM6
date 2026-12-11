'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const RM6 = require('../src/rm6');

const DAY = 86400000;
const T0 = Date.parse('2026-01-01T00:00:00Z');

test('remember stores a memory with sane defaults', () => {
  const store = RM6.createStore();
  const { memory, merged } = RM6.remember(store, 'User prefers dark mode');
  assert.equal(merged, false);
  assert.equal(memory.type, 'fact');
  assert.equal(memory.status, 'active');
  assert.equal(memory.importance, 0.6);
  assert.equal(memory.confidence, 0.8);
  assert.equal(memory.recallCount, 0);
  assert.ok(memory.id.startsWith('m_'));
  assert.equal(store.memories.length, 1);
});

test('remember rejects empty text', () => {
  const store = RM6.createStore();
  assert.throws(() => RM6.remember(store, '   '), /non-empty/);
  assert.throws(() => RM6.remember(store, ''), /non-empty/);
  assert.throws(() => RM6.remember(store, null), /non-empty/);
});

test('secrets are redacted before storage', () => {
  const store = RM6.createStore();
  const { memory, redacted } = RM6.remember(
    store, 'Deploy key is sk-abcdefgh12345678 and password=hunter2secret');
  assert.equal(redacted, true);
  assert.equal(memory.redacted, true);
  assert.ok(!memory.text.includes('sk-abcdefgh'));
  assert.ok(!memory.text.includes('hunter2secret'));
  assert.ok(memory.text.includes('[redacted]'));
});

test('redaction covers GitHub, AWS and bearer tokens', () => {
  const out = RM6.redact(
    'ghp_abcdefgh12345678 AKIAIOSFODNN7EXAMPLE Bearer abcdefgh12345678');
  assert.equal(out.redacted, true);
  assert.ok(!out.text.includes('ghp_'));
  assert.ok(!out.text.includes('AKIA'));
  assert.ok(!out.text.includes('abcdefgh12345678'));
});

test('near-duplicates merge and strengthen instead of duplicating', () => {
  const store = RM6.createStore();
  const first = RM6.remember(store, 'The project database is Postgres 16',
    { importance: 0.5, confidence: 0.5 });
  const second = RM6.remember(store, 'The project database is Postgres 16!',
    { tags: ['db'] });
  assert.equal(second.merged, true);
  assert.equal(store.memories.length, 1);
  assert.ok(second.memory.importance > 0.5);
  assert.ok(second.memory.confidence > 0.5);
  assert.deepEqual(second.memory.tags, ['db']);
  assert.equal(first.memory.id, second.memory.id);
});

test('a changed subject fact supersedes the old one, keeping history', () => {
  const store = RM6.createStore();
  const old = RM6.remember(store, 'The project uses Postgres',
    { subject: 'project.stack' }).memory;
  const fresh = RM6.remember(store, 'The project uses SQLite',
    { subject: 'project.stack' }).memory;
  assert.equal(old.status, 'superseded');
  assert.equal(old.supersededBy, fresh.id);
  assert.equal(fresh.supersedes, old.id);
  assert.equal(fresh.status, 'active');
  assert.equal(store.memories.length, 2);
  const out = RM6.recall(store, 'project uses');
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].memory.id, fresh.id);
});

test('strength decays: an old episode is weaker than a fresh fact', () => {
  const store = RM6.createStore();
  const episode = RM6.remember(store, 'Met the design team for lunch',
    { type: 'episode', now: T0 }).memory;
  const fact = RM6.remember(store, 'The office is in Berlin',
    { type: 'fact', now: T0 + 60 * DAY }).memory;
  const now = T0 + 60 * DAY;
  assert.ok(RM6.strength(episode, now) < RM6.strength(fact, now));
  assert.ok(RM6.strength(episode, now) < RM6.strength(episode, T0));
});

test('preferences decay slower than episodes', () => {
  const store = RM6.createStore();
  const pref = RM6.remember(store, 'User prefers tea over coffee',
    { type: 'preference', now: T0 }).memory;
  const ep = RM6.remember(store, 'Drank tea at the conference',
    { type: 'episode', now: T0 }).memory;
  const later = T0 + 30 * DAY;
  assert.ok(RM6.strength(pref, later) > RM6.strength(ep, later));
});

test('being recalled and marked useful raises strength', () => {
  const store = RM6.createStore();
  const m = RM6.remember(store, 'Release checklist lives in the wiki',
    { now: T0 }).memory;
  const before = RM6.strength(m, T0 + DAY);
  RM6.recall(store, 'release checklist', { now: T0 + DAY });
  RM6.feedback(store, m.id, 'useful', { now: T0 + DAY });
  assert.ok(RM6.strength(m, T0 + DAY) > before);
});

test('recall ranks the lexically relevant memory first', () => {
  const store = RM6.createStore();
  RM6.remember(store, 'User prefers dark mode themes everywhere');
  RM6.remember(store, 'Postgres database backup schedule runs nightly');
  RM6.remember(store, 'The office plants need watering on Mondays');
  const out = RM6.recall(store, 'postgres backup');
  assert.equal(out.results[0].memory.text,
    'Postgres database backup schedule runs nightly');
  assert.ok(out.pack.includes('Postgres'));
  assert.ok(!out.pack.includes('dark mode'));
});

test('recall packs into the token budget, skipping oversized items', () => {
  const store = RM6.createStore();
  RM6.remember(store, 'alpha ' + 'filler words here '.repeat(30));
  const short = RM6.remember(store, 'alpha beta').memory;
  const out = RM6.recall(store, 'alpha', { budgetTokens: 6 });
  assert.ok(out.tokensUsed <= 6);
  assert.deepEqual(out.results.map(r => r.memory.id), [short.id]);
});

test('recall honours type and tag filters', () => {
  const store = RM6.createStore();
  RM6.remember(store, 'Deploy uses blue green releases',
    { type: 'procedure', tags: ['deploy'] });
  RM6.remember(store, 'Deploy window is Friday afternoon',
    { type: 'fact', tags: ['deploy'] });
  const byType = RM6.recall(store, 'deploy', { type: 'fact' });
  assert.equal(byType.results.length, 1);
  assert.equal(byType.results[0].memory.type, 'fact');
  const byTag = RM6.recall(store, 'deploy', { tags: ['missing'] });
  assert.equal(byTag.results.length, 0);
});

test('recall updates recallCount and lastRecalledAt', () => {
  const store = RM6.createStore();
  const m = RM6.remember(store, 'Standup is at nine thirty', { now: T0 }).memory;
  assert.equal(m.lastRecalledAt, null);
  RM6.recall(store, 'standup', { now: T0 + DAY });
  assert.equal(m.recallCount, 1);
  assert.equal(m.lastRecalledAt, new Date(T0 + DAY).toISOString());
});

test('learn extracts preferences, remember-that and decisions', () => {
  const store = RM6.createStore();
  const added = RM6.learn(store, [
    'Remember that the staging server resets every Sunday',
    'I prefer TypeScript for new services',
    'We decided to ship the beta on Friday',
    'My name is Alex',
    'The project uses SQLite',
    'Always run the tests before merging'
  ].join('\n'));
  assert.equal(added.length, 6);
  const byType = t => added.filter(m => m.type === t);
  assert.equal(byType('preference').length, 1);
  assert.equal(byType('procedure').length, 1);
  assert.ok(added.some(m => m.text.includes('staging server')));
  assert.ok(added.some(m => m.text.includes('Alex')));
  assert.ok(added.every(m => m.tags.includes('learned')));
});

test('learn skips questions and secrets, invents nothing', () => {
  const store = RM6.createStore();
  const added = RM6.learn(store, [
    'What database should we use?',
    'Remember that password=hunter2secret',
    'The weather is nice today',
    'I prefer tea'
  ].join('\n'));
  assert.equal(added.length, 1);
  assert.ok(added[0].text.includes('tea'));
  assert.equal(store.memories.length, 1);
});

test('feedback useful boosts, wrong quarantines after two strikes', () => {
  const store = RM6.createStore();
  const m = RM6.remember(store, 'The API rate limit is 100 per minute',
    { confidence: 0.9 }).memory;
  RM6.feedback(store, m.id, 'useful');
  assert.equal(m.usefulCount, 1);
  assert.ok(m.confidence > 0.9);
  RM6.feedback(store, m.id, 'wrong');
  assert.equal(m.status, 'active');
  RM6.feedback(store, m.id, 'wrong');
  assert.equal(m.status, 'quarantined');
  const out = RM6.recall(store, 'rate limit');
  assert.equal(out.results.length, 0);
  assert.throws(() => RM6.feedback(store, 'nope', 'useful'), /no memory/);
  assert.throws(() => RM6.feedback(store, m.id, 'meh'), /verdict/);
});

test('consolidate merges duplicates and archives decayed memories', () => {
  const store = RM6.importJSON(JSON.stringify({
    memories: [
      { id: 'a', text: 'Backup runs every night at midnight', type: 'fact',
        createdAt: new Date(T0).toISOString() },
      { id: 'b', text: 'Backup runs every night at midnight', type: 'fact',
        createdAt: new Date(T0).toISOString() },
      { id: 'c', text: 'Had a quick chat about the roadmap', type: 'episode',
        importance: 0.2, confidence: 0.3,
        createdAt: new Date(T0).toISOString() }
    ]
  }));
  const report = RM6.consolidate(store, { now: T0 + 90 * DAY });
  assert.equal(report.merged, 1);
  assert.ok(report.archived >= 1);
  assert.equal(report.active, 1);
});

test('forget removes a memory permanently', () => {
  const store = RM6.createStore();
  const m = RM6.remember(store, 'Temporary note about parking').memory;
  assert.equal(RM6.forget(store, m.id), true);
  assert.equal(RM6.forget(store, m.id), false);
  assert.equal(store.memories.length, 0);
});

test('list filters by type, status, tag and query', () => {
  const store = RM6.createStore();
  RM6.remember(store, 'User likes spicy food', { type: 'preference', tags: ['food'] });
  RM6.remember(store, 'Lunch was at the noodle place', { type: 'episode', tags: ['food'] });
  assert.equal(RM6.list(store, { type: 'preference' }).length, 1);
  assert.equal(RM6.list(store, { tag: 'food' }).length, 2);
  assert.equal(RM6.list(store, { status: 'active' }).length, 2);
  assert.equal(RM6.list(store, { query: 'noodle' }).length, 1);
});

test('stats counts by type/status and finds top tags', () => {
  const store = RM6.createStore();
  RM6.remember(store, 'Fact one about servers', { tags: ['ops'] });
  RM6.remember(store, 'User prefers vim keybindings',
    { type: 'preference', tags: ['ops', 'editor'] });
  const s = RM6.stats(store);
  assert.equal(s.total, 2);
  assert.equal(s.active, 2);
  assert.equal(s.byType.fact, 1);
  assert.equal(s.byType.preference, 1);
  assert.equal(s.byStatus.active, 2);
  assert.ok(s.avgStrength > 0 && s.avgStrength <= 1);
  assert.deepEqual(s.topTags[0], { tag: 'ops', count: 2 });
});

test('export/import JSON round-trips', () => {
  const store = RM6.createStore();
  RM6.remember(store, 'User prefers dark mode', { type: 'preference', tags: ['ui'] });
  RM6.remember(store, 'The project uses SQLite', { subject: 'project.stack' });
  const restored = RM6.importJSON(RM6.exportJSON(store));
  assert.equal(restored.memories.length, 2);
  assert.equal(restored.memories[0].text, 'User prefers dark mode');
  assert.deepEqual(restored.memories[0].tags, ['ui']);
  assert.equal(restored.memories[1].subject, 'project.stack');
});

test('importJSON rejects invalid input', () => {
  assert.throws(() => RM6.importJSON('not json'), /invalid JSON/);
  assert.throws(() => RM6.importJSON('{"nope":1}'), /memories array/);
  assert.throws(
    () => RM6.importJSON('{"memories":[{"type":"fact"}]}'), /no text/);
  assert.throws(
    () => RM6.importJSON('{"memories":[{"text":"x","type":"dream"}]}'),
    /unknown type/);
});

test('exportMarkdown groups by type with strength', () => {
  const store = RM6.createStore();
  RM6.remember(store, 'User prefers dark mode', { type: 'preference' });
  RM6.remember(store, 'The office is in Berlin', { type: 'fact' });
  const md = RM6.exportMarkdown(store);
  assert.ok(md.includes('# RM6 memories'));
  assert.ok(md.includes('## fact (1)'));
  assert.ok(md.includes('## preference (1)'));
  assert.ok(md.includes('## episode (0)'));
  assert.ok(/strength \d+%/.test(md));
});

test('token estimate and tokenizer behave sanely', () => {
  assert.equal(RM6.estimateTokens(''), 0);
  assert.equal(RM6.estimateTokens('abcd'), 1);
  assert.equal(RM6.estimateTokens('a'.repeat(41)), 11);
  assert.deepEqual(RM6.tokenize('The Quick, brown FOX!'), ['quick', 'brown', 'fox']);
});

test('CLI demo runs and shows recall', () => {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, '..', 'src', 'cli.js'), 'demo'],
    { encoding: 'utf8' });
  assert.ok(out.includes('Recalled memories'));
  assert.ok(out.includes('superseded'));
});

test('CLI add then recall round-trips through a store file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm6-test-'));
  const storeFile = path.join(dir, 'store.json');
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  execFileSync(process.execPath,
    [cli, 'add', 'User prefers dark mode', '--type', 'preference',
     '--store', storeFile], { encoding: 'utf8' });
  const out = execFileSync(process.execPath,
    [cli, 'recall', 'dark mode', '--store', storeFile], { encoding: 'utf8' });
  assert.ok(out.includes('dark mode'));
  const stats = execFileSync(process.execPath,
    [cli, 'stats', '--store', storeFile], { encoding: 'utf8' });
  assert.ok(stats.includes('Total: 1'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('MCP server answers initialize and tools/list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm6-mcp-'));
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'rm6_remember',
        arguments: { text: 'User prefers dark mode', type: 'preference' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'rm6_stats', arguments: {} } })
  ].join('\n') + '\n';
  const res = spawnSync(process.execPath,
    [path.join(__dirname, '..', 'src', 'mcp.js')],
    { input, encoding: 'utf8', timeout: 10000,
      env: { ...process.env, RM6_STORE: path.join(dir, 'store.json') } });
  assert.equal(res.status, 0, res.stderr);
  const replies = res.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(replies.length, 4);
  assert.equal(replies[0].result.serverInfo.name, 'rm6');
  const toolNames = replies[1].result.tools.map(t => t.name);
  assert.deepEqual(toolNames,
    ['rm6_remember', 'rm6_recall', 'rm6_learn', 'rm6_stats']);
  assert.equal(replies[2].result.isError, false);
  const stats = JSON.parse(replies[3].result.content[0].text);
  assert.equal(stats.total, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
