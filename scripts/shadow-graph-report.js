const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const traceFile = path.join(root, '.codex_tmp', 'logs', 'chat-trace.jsonl');
const limit = Math.max(1, Number(process.env.ECHO_SHADOW_REPORT_LIMIT || 100));

function average(items, key) {
  const values = items.map(item => Number(item.metrics?.[key])).filter(Number.isFinite);
  return values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4)) : null;
}

if (!fs.existsSync(traceFile)) {
  console.log(JSON.stringify({ ok: true, events: 0, note: 'No shadow trace exists yet.' }, null, 2));
  process.exit(0);
}

const entries = fs.readFileSync(traceFile, 'utf-8')
  .split(/\r?\n/)
  .filter(Boolean)
  .map(line => {
    try { return JSON.parse(line); } catch (error) { return null; }
  })
  .filter(Boolean);

const allEvents = entries.filter(entry => entry.stage === 'shadow_graph');
const graphVersion = [...allEvents].reverse().find(entry => entry.graphVersion)?.graphVersion || 'legacy';
const events = allEvents
  .filter(entry => graphVersion === 'legacy' ? !entry.graphVersion : entry.graphVersion === graphVersion)
  .slice(-limit);
const errors = entries.filter(entry => entry.stage === 'shadow_graph_error').slice(-limit);
const characters = [...new Set(events.map(event => event.slug))];
const contaminated = events.filter(event => (event.evidence || []).some(item => item.characterId !== event.slug));

console.log(JSON.stringify({
  ok: contaminated.length === 0,
  graphVersion,
  events: events.length,
  errors: errors.length,
  characters,
  sources: Object.fromEntries(['text', 'voice'].map(source => [source, events.filter(event => event.source === source).length])),
  averages: {
    legacySimilarity: average(events, 'legacySimilarity'),
    contextRelevance: average(events, 'contextRelevance'),
    novelty: average(events, 'novelty'),
    graphLatencyMs: average(events, 'graphLatencyMs'),
  },
  validationFailures: events.filter(event => event.validation?.pass === false).length,
  lowNovelty: events.filter(event => Number(event.metrics?.novelty) < 0.1).length,
  crossCharacterEvidence: contaminated.length,
  checkpoint: path.join(root, '.codex_tmp', 'checkpoints', 'shadow-reply.sqlite'),
}, null, 2));
