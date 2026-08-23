function safeId(value) {
  return String(value || 'case').replace(/[^a-zA-Z0-9:_-]+/g, '-');
}

function lastUserTurn(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index] && messages[index].role === 'user') return index;
  }
  return -1;
}

function createReplyGraphCaptureAdapter({ runtime, runId = 'human-lens', now = Date.now } = {}) {
  if (!runtime || typeof runtime.run !== 'function') {
    throw new Error('reply graph capture requires runtime.run');
  }

  async function respond(scenario) {
    const messages = Array.isArray(scenario && scenario.messages) ? scenario.messages : [];
    const userIndex = lastUserTurn(messages);
    if (userIndex < 0) throw new Error(`场景 ${scenario && scenario.id || '<unknown>'} 缺少 user 消息`);

    const characterId = String(scenario.character || 'unknown');
    const caseId = safeId(scenario.id);
    const requestId = `human-lens:${safeId(runId)}:${caseId}`;
    const result = await runtime.run({
      requestId,
      threadId: `${requestId}:${safeId(characterId)}`,
      characterId,
      mode: 'main',
      source: 'test',
      messages: messages.slice(0, userIndex),
      userMessage: String(messages[userIndex].content || ''),
      emotion: scenario.emotion && typeof scenario.emotion === 'object'
        ? scenario.emotion
        : { current: 'calm' },
      startedAt: Number(now()),
    });

    const evidence = (result.retrievedMemories || []).map(item => ({
      character: item.characterId,
      sourceType: item.sourceType,
      evidenceId: item.sourceId,
      score: item.score,
    }));

    return {
      text: String(result.finalReply || ''),
      trace: {
        operation: 'reply_graph',
        memoryReads: evidence,
        memoryWrites: [],
      },
      capture: {
        replyPath: 'reply_graph',
        requestId,
        dialogueAct: result.dialogueAct,
        topic: result.currentTopic,
        validation: result.validation,
        metrics: result.metrics,
        evidence,
        nodeTrace: result.nodeTrace || [],
      },
    };
  }

  return { respond };
}

module.exports = { createReplyGraphCaptureAdapter };
