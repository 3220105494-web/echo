/*
 * Adapted from Project AIRI 0.11.3, packages/core-agent/src/messages/compaction.ts.
 * Copyright Moeru AI Project AIRI Team. MIT License.
 */

function compactRawConversationEntries({ entries = [], recentTurnLimit = 6, summarizeCompactedHistory } = {}) {
  if (recentTurnLimit <= 0) return structuredClone(entries);
  const messages = structuredClone(entries);
  const turns = [];
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role === 'user') turns.push(index);
  }
  if (turns.length <= recentTurnLimit) return messages;

  const keepFrom = turns[turns.length - recentTurnLimit];
  const removed = messages.slice(0, keepFrom);
  const kept = messages.slice(keepFrom);
  const removedTurnCount = removed.filter(message => message.role === 'user').length;
  const summary = summarizeCompactedHistory?.({
    removedTurnCount,
    originalItems: messages,
    keptItems: kept,
  }) || `已压缩${removedTurnCount}轮较早对话，原文仍保存在完整记录中。`;

  return [
    {
      role: 'system',
      content: `【较早对话摘要】\n${summary}`,
      metadata: {
        projection: 'compacted-history',
        removedTurnCount,
      },
    },
    ...kept,
  ];
}

module.exports = { compactRawConversationEntries };
