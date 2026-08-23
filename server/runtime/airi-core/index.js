const { createContextRegistry } = require('./context-registry');
const { createSessionPort } = require('./session-port');
const { createForegroundStreamPort } = require('./foreground-stream-port');
const { projectConversationEntries, projectLingxiContext } = require('./message-projection');
const { compactRawConversationEntries } = require('./conversation-compaction');

function createAiriCoreAgentRuntime({
  replyRuntime,
  deliveryMode = 'shadow',
  now = Date.now,
  context = createContextRegistry(),
  session = createSessionPort(),
  stream = createForegroundStreamPort(),
  recentTurnLimit = 6,
  summarizeCompactedHistory,
} = {}) {
  if (!replyRuntime || typeof replyRuntime.run !== 'function') {
    throw new Error('AIRI core runtime requires replyRuntime.run');
  }

  async function ingest(input = {}) {
    const sessionId = String(input.sessionId || 'default');
    const characterId = String(input.characterId || 'unknown');
    const userMessage = String(input.userMessage || '');
    const priorMessages = session.getSessionMessages(sessionId);
    const contextSnapshot = context.snapshot();
    const compactedHistory = compactRawConversationEntries({
      entries: priorMessages,
      recentTurnLimit,
      summarizeCompactedHistory,
    });
    const projectedContext = projectLingxiContext({
      contextSnapshot,
      memoryEvidence: Array.isArray(input.memoryEvidence) ? input.memoryEvidence : [],
      emotion: input.emotion || {},
    });
    const providerMessages = [
      ...projectedContext,
      ...compactedHistory,
      { role: 'user', content: userMessage },
    ];
    const contextMessages = providerMessages.filter(message => message.role === 'system');
    const projectedHistory = compactedHistory.filter(message => message.role === 'user' || message.role === 'assistant');

    session.appendSessionMessage(sessionId, { role: 'user', content: userMessage });
    const reply = await replyRuntime.run({
      requestId: String(input.requestId || `airi-${now()}`),
      threadId: String(input.threadId || `airi:${characterId}:${sessionId}`),
      characterId,
      source: input.source || 'text',
      fast: Boolean(input.fast),
      messages: projectedHistory,
      contextMessages,
      userMessage,
      emotion: input.emotion || {},
    });

    if (reply.finalReply) {
      session.appendSessionMessage(sessionId, { role: 'assistant', content: reply.finalReply });
      stream.patch({ sessionId, characterId, role: 'assistant', content: reply.finalReply });
    }

    return {
      deliveryMode,
      sessionId,
      characterId,
      generation: session.getSessionGeneration(sessionId),
      contextSnapshot,
      providerMessages,
      reply,
    };
  }

  return {
    ingest,
    resetSession: session.resetSession,
    context,
    session,
    stream,
    deliveryMode,
  };
}

module.exports = {
  createAiriCoreAgentRuntime,
  createContextRegistry,
  createSessionPort,
  createForegroundStreamPort,
  projectConversationEntries,
  projectLingxiContext,
  compactRawConversationEntries,
};
