/*
 * Adapted from Project AIRI 0.11.3, packages/core-agent/src/runtime/context-registry.ts.
 * Copyright Moeru AI Project AIRI Team. MIT License.
 */

function defaultGetSourceKey(event, fallback = 'unknown') {
  const metadataSource = event?.metadata?.source;
  if (metadataSource?.extension?.id) return `${metadataSource.extension.id}:${metadataSource.id}`;
  if (metadataSource?.id) return String(metadataSource.id);
  return String(event?.source || fallback);
}

function createContextRegistry(options = {}) {
  const historyLimit = Number(options.historyLimit ?? 400);
  const getSourceKey = options.getSourceKey || defaultGetSourceKey;
  let active = new Map();
  let history = [];

  function ingest(envelope) {
    const sourceKey = getSourceKey(envelope);
    const stored = structuredClone(envelope);
    if (!active.has(sourceKey)) active.set(sourceKey, []);
    let result;

    if (envelope.strategy === 'replace-self') {
      active.set(sourceKey, [stored]);
      result = { sourceKey, mutation: 'replace', entryCount: 1 };
    } else if (envelope.strategy === 'append-self') {
      active.get(sourceKey).push(stored);
      result = { sourceKey, mutation: 'append', entryCount: active.get(sourceKey).length };
    }

    history = [...history, { ...stored, sourceKey }].slice(-historyLimit);
    return result;
  }

  function reset() {
    active = new Map();
    history = [];
  }

  function snapshot() {
    return Object.fromEntries(
      Array.from(active, ([sourceKey, messages]) => [sourceKey, structuredClone(messages)]),
    );
  }

  return {
    ingest,
    reset,
    snapshot,
    activeContexts: snapshot,
    contextHistory: () => structuredClone(history),
  };
}

module.exports = { createContextRegistry };
