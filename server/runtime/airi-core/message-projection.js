/*
 * Adapted from Project AIRI 0.11.3 context-prompt.ts and projection.ts.
 * Copyright Moeru AI Project AIRI Team. MIT License.
 */

function formatContextPromptText(snapshot) {
  const lines = Object.entries(snapshot || {}).flatMap(([contextId, messages]) => (
    (Array.isArray(messages) ? messages : [])
      .filter(message => message && message.text)
      .map(message => `- ${contextId}: ${message.text}`)
  ));
  return lines.length ? ['[Context]', ...lines].join('\n') : '';
}

function projectConversationEntries({ entries = [], contextSnapshot = {} } = {}) {
  const contextText = formatContextPromptText(contextSnapshot);
  return [
    ...(contextText ? [{ role: 'system', content: contextText, metadata: { projection: 'runtime-context' } }] : []),
    ...structuredClone(entries),
  ];
}

function projectLingxiContext({ contextSnapshot = {}, memoryEvidence = [], emotion = {} } = {}) {
  const projected = [];
  const contextText = formatContextPromptText(contextSnapshot);
  if (contextText) {
    projected.push({ role: 'system', content: contextText, metadata: { projection: 'runtime-context' } });
  }
  if (memoryEvidence.length) {
    const evidenceLines = memoryEvidence.map(item => (
      `- 证据ID：${item.sourceId}\n  摘要：${String(item.summary || '')}`
    ));
    projected.push({
      role: 'system',
      content: ['【检索证据】', ...evidenceLines].join('\n'),
      metadata: {
        projection: 'memory-evidence',
        evidenceIds: memoryEvidence.map(item => String(item.sourceId)),
      },
    });
  }
  if (emotion.current) {
    projected.push({
      role: 'system',
      content: `【连续情绪】\n当前情绪：${emotion.current}`,
      metadata: { projection: 'emotion-state' },
    });
  }
  return projected;
}

module.exports = { formatContextPromptText, projectConversationEntries, projectLingxiContext };
