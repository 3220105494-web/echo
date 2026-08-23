const fs = require('fs');

function parseJsonLines(content) {
  const records = [];
  let malformed = 0;
  for (const line of String(content || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch (_error) {
      malformed += 1;
    }
  }
  return { records, malformed };
}

function categoryForDialogueAct(dialogueAct) {
  if (dialogueAct === 'recall') return 'memory';
  if (dialogueAct === 'emotion') return 'emotion';
  if (dialogueAct === 'followup') return 'context';
  if (dialogueAct === 'request') return 'relationship';
  return 'naturalness';
}

function reviewDimensionsFor(dialogueAct) {
  const dimensions = ['human_likeness', 'style_fingerprint'];
  if (dialogueAct === 'recall') dimensions.push('memory_grounding');
  if (dialogueAct === 'emotion') dimensions.push('emotion_continuity');
  if (dialogueAct === 'followup') dimensions.push('context_alignment');
  if (dialogueAct === 'request') dimensions.push('relationship_boundary');
  return dimensions;
}

function createChatTraceCaptureAdapter({ traceFile, fsImpl = fs } = {}) {
  if (!traceFile) throw new Error('chat trace capture requires traceFile');

  function buildSuite({ slug, limit = 40 } = {}) {
    const { records, malformed } = parseJsonLines(fsImpl.readFileSync(traceFile, 'utf8'));
    const graphByRequest = new Map();
    for (const record of records) {
      if (record && record.stage === 'reply_graph' && record.requestId) {
        graphByRequest.set(record.requestId, record);
      }
    }

    const finals = records.filter(record => (
      record
      && record.stage === 'final'
      && record.replyPath === 'reply_graph'
      && record.slug === slug
      && record.requestId
      && record.reply
      && graphByRequest.has(record.requestId)
    ));
    const requestedLimit = Math.max(0, Math.trunc(Number(limit) || 0));
    const selected = requestedLimit === 0 ? [] : finals.slice(-requestedLimit);
    const cases = selected.map((finalRecord, index) => {
      const graphRecord = graphByRequest.get(finalRecord.requestId);
      const dialogueAct = graphRecord.dialogueAct || 'casual';
      const evidence = (graphRecord.evidence || []).map(item => ({
        character: item.characterId,
        sourceType: item.sourceType,
        evidenceId: item.sourceId,
        score: item.score,
      }));
      return {
        id: `trace-${String(index + 1).padStart(3, '0')}-${finalRecord.requestId}`,
        category: categoryForDialogueAct(dialogueAct),
        character: slug,
        reviewDimensions: reviewDimensionsFor(dialogueAct),
        messages: [{ role: 'user', content: String(finalRecord.user || '') }],
        constraints: { maxEllipsis: 1 },
        output: {
          text: String(finalRecord.reply),
          trace: {
            operation: 'reply_graph_observation',
            memoryReads: evidence,
            memoryWrites: [],
          },
          capture: {
            replyPath: 'reply_graph',
            requestId: finalRecord.requestId,
            observedAt: finalRecord.at || null,
            graphVersion: graphRecord.graphVersion || null,
            dialogueAct,
            topic: graphRecord.topic || 'casual',
            validation: graphRecord.validation || { pass: true, issues: [] },
            metrics: graphRecord.metrics || {},
            evidence,
            nodeTrace: graphRecord.nodeTrace || [],
          },
        },
      };
    });

    return {
      name: `${slug}-observed-reply-graph`,
      version: '1.0.0',
      locked: false,
      source: 'chat_trace_observation',
      malformedTraceLines: malformed,
      cases,
    };
  }

  return { buildSuite };
}

module.exports = { createChatTraceCaptureAdapter };
