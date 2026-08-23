const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const traceFile = path.join(root, '.codex_tmp', 'logs', 'chat-trace.jsonl');
const limit = Math.max(1, Number(process.env.ECHO_REPLY_REPORT_LIMIT || 100));

function average(items, key) {
  const values = items.map(item => Number(item.metrics?.[key])).filter(Number.isFinite);
  return values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4)) : null;
}

const entries = fs.existsSync(traceFile)
  ? fs.readFileSync(traceFile, 'utf-8').split(/\r?\n/).filter(Boolean).map(line => {
    try { return JSON.parse(line); } catch (error) { return null; }
  }).filter(Boolean)
  : [];
const allEvents = entries.filter(entry => entry.stage === 'reply_graph');
const graphVersion = [...allEvents].reverse().find(entry => entry.graphVersion)?.graphVersion || null;
const events = allEvents.filter(entry => !graphVersion || entry.graphVersion === graphVersion).slice(-limit);
const errors = entries
  .filter(entry => entry.stage === 'reply_graph_error' && (!graphVersion || entry.graphVersion === graphVersion))
  .slice(-limit);
const contaminated = events.filter(event => (event.evidence || []).some(item => item.characterId !== event.slug));

console.log(JSON.stringify({
  ok: errors.length === 0 && contaminated.length === 0,
  graphVersion,
  events: events.length,
  errors: errors.length,
  characters: [...new Set(events.map(event => event.slug))],
  sources: Object.fromEntries(['text', 'voice'].map(source => [source, events.filter(event => event.source === source).length])),
  averages: {
    contextRelevance: average(events, 'contextRelevance'),
    novelty: average(events, 'novelty'),
    graphLatencyMs: average(events, 'graphLatencyMs'),
    generationAttempts: average(events, 'generationAttempts'),
  },
  rewrites: events.filter(event => Number(event.metrics?.rewriteCount) > 0).length,
  validationFailures: events.filter(event => event.validation?.pass === false).length,
  lowNovelty: events.filter(event => Number(event.metrics?.novelty) < 0.18).length,
  crossCharacterEvidence: contaminated.length,
  checkpoint: path.join(root, '.codex_tmp', 'checkpoints', 'reply.sqlite'),
  rollback: 'Set ECHO_REPLY_GRAPH_MODE=legacy and restart Lingxi.',
}, null, 2));
