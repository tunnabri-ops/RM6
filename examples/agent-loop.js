'use strict';
/*
 * A tiny agent loop with RM6: remember, learn from a transcript,
 * recall into a token budget, then feed back what was useful.
 * Run: node examples/agent-loop.js
 */
const RM6 = require('../src/rm6');

const store = RM6.createStore();

// 1. Explicit memories.
RM6.remember(store, 'User prefers concise answers with code first',
  { type: 'preference', tags: ['style'], importance: 0.9 });
RM6.remember(store, 'Always run the test suite before tagging a release',
  { type: 'procedure', tags: ['release'] });

// 2. Learn from what the user said — questions are skipped, nothing invented.
const learned = RM6.learn(store, [
  'My name is Alex',
  'I prefer TypeScript for new services',
  'We decided to ship the beta on Friday',
  'What should we do about caching?'
].join('\n'));
console.log(`Learned ${learned.length} memories from the transcript.`);

// 3. A fact changes: the old one is superseded, kept as history.
RM6.remember(store, 'The project uses Postgres', { subject: 'project.stack' });
RM6.remember(store, 'The project uses SQLite', { subject: 'project.stack' });

// 4. Before answering, recall what matters — packed into a token budget.
const out = RM6.recall(store, 'concise answers, and what does the project use?', {
  budgetTokens: 160
});
console.log('\n' + out.pack);
console.log(`\n(${out.results.length} memories, ~${out.tokensUsed} tokens)`);

// 5. The top memory helped: reinforce it so it survives longer.
if (out.results.length) {
  RM6.feedback(store, out.results[0].memory.id, 'useful');
  console.log(`Reinforced: "${out.results[0].memory.text}"`);
}

// 6. Housekeeping and a quick health check.
const report = RM6.consolidate(store);
const s = RM6.stats(store);
console.log(`\nConsolidate: merged ${report.merged}, archived ${report.archived}.`);
console.log(`Store: ${s.total} memories, ${s.active} active, ` +
  `${s.byStatus.superseded} superseded, avg strength ` +
  `${Math.round(s.avgStrength * 100)}%.`);
