/* AgentSessionPort-compatible local session store for Lingxi. */

function createSessionPort() {
  const sessions = new Map();

  function ensureSession(sessionId) {
    const id = String(sessionId);
    if (!sessions.has(id)) sessions.set(id, { generation: 0, messages: [] });
    return sessions.get(id);
  }

  function getSessionMessages(sessionId) {
    return structuredClone(ensureSession(sessionId).messages);
  }

  function appendSessionMessage(sessionId, message) {
    ensureSession(sessionId).messages.push(structuredClone(message));
  }

  function getSessionGeneration(sessionId) {
    return ensureSession(sessionId).generation;
  }

  function resetSession(sessionId) {
    const session = ensureSession(sessionId);
    session.messages = [];
    session.generation += 1;
    return session.generation;
  }

  return {
    ensureSession,
    getSessionMessages,
    appendSessionMessage,
    getSessionGeneration,
    resetSession,
  };
}

module.exports = { createSessionPort };
