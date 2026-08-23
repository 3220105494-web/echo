const fs = require('fs');
const path = require('path');
if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;
const { z } = require('zod/v4');
const {
  StateGraph,
  StateSchema,
  ReducedValue,
  START,
  END,
} = require('@langchain/langgraph');
const { SqliteSaver } = require('@langchain/langgraph-checkpoint-sqlite');
const { createLangGraphMemoryAdapter } = require('../adapters/langgraph-memory-adapter');
const { semanticSimilarity } = require('../services/semantic-novelty');
const { createCheckpointRetention } = require('../services/checkpoint-retention');

const messageSchema = z.object({ role: z.string(), content: z.string() });
const evidenceSchema = z.object({
  characterId: z.string(),
  sourceType: z.string(),
  sourceId: z.string(),
  score: z.number(),
  summary: z.string(),
  facts: z.array(z.string()).default(() => []),
  direction: z.string().default(''),
  responseConstraints: z.array(z.string()).default(() => []),
  requiredGroups: z.array(z.array(z.string())).default(() => []),
  rejectPatterns: z.array(z.string()).default(() => []),
  role: z.string().optional(),
  timestamp: z.number().nullable().optional(),
});

const ReplyState = new StateSchema({
  requestId: z.string(),
  characterId: z.string(),
  threadId: z.string(),
  mode: z.enum(['shadow', 'main']).default('shadow'),
  source: z.enum(['text', 'voice', 'test']).default('text'),
  fast: z.boolean().default(false),
  messages: z.array(messageSchema).default(() => []),
  contextMessages: z.array(messageSchema).default(() => []),
  userMessage: z.string(),
  dialogueAct: z.enum(['recall', 'request', 'emotion', 'followup', 'casual']).default('casual'),
  currentTopic: z.string().default('casual'),
  lastAssistantClaim: z.string().default(''),
  referents: z.record(z.string(), z.string()).default(() => ({})),
  emotion: z.record(z.string(), z.unknown()).default(() => ({})),
  memoryPlan: z.object({
    required: z.boolean(),
    includeRawEvidence: z.boolean(),
    reason: z.string(),
    dialogueAct: z.string().default('casual'),
    topic: z.string().default('casual'),
  }).default(() => ({
    required: false,
    includeRawEvidence: false,
    reason: 'casual',
    dialogueAct: 'casual',
    topic: 'casual',
  })),
  retrievedMemories: new ReducedValue(
    z.array(evidenceSchema).default(() => []),
    {
      inputSchema: z.array(evidenceSchema),
      reducer: (current, update) => {
        const merged = [...current, ...update];
        const seen = new Set();
        return merged.filter(item => {
          const key = `${item.characterId}:${item.sourceType}:${item.sourceId}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      },
    },
  ),
  rawReply: z.string().default(''),
  legacyReply: z.string().default(''),
  initialDraftReply: z.string().default(''),
  draftReply: z.string().default(''),
  validation: z.object({
    pass: z.boolean(),
    issues: z.array(z.string()),
    roleIsolation: z.boolean(),
    noveltyScore: z.number(),
  }).default(() => ({ pass: true, issues: [], roleIsolation: true, noveltyScore: 1 })),
  rewriteCount: z.number().default(0),
  generationAttempts: z.number().default(0),
  finalReply: z.string().default(''),
  metrics: z.record(z.string(), z.unknown()).default(() => ({})),
  startedAt: z.number(),
  completedAt: z.number().default(0),
  nodeTrace: new ReducedValue(
    z.array(z.string()).default(() => []),
    { inputSchema: z.array(z.string()), reducer: (current, update) => [...current, ...update] },
  ),
});

function compact(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/g, '');
}

function similarity(left, right) {
  return semanticSimilarity(left, right);
}

function detectDialogueAct(text) {
  const value = String(text || '').trim();
  if (/记得|回忆|以前|上次|之前|当时|说过|答应过/.test(value)) return 'recall';
  if (/^(?:嗯+|对(?:啊|呀|的|哦)?|没错|就是|确实|可不是|是的|没有|没啊|哪有|才没有|好|好吧|行|知道了|ok|(?:.{0,4})?收到(?:了|啦)?)[！!？?。.]?$/i.test(value)) return 'followup';
  if (/^(?:那咋了|然后呢|所以呢|什么意思|啥意思|咋了)[？?。.]?$/.test(value)
      || /^那你(?:说说|讲讲|倒是说说)/.test(value)) return 'followup';
  if (/^(?:呜+|哭+|嘤+|qaq|t+t+)[！!。.]?$/i.test(value) || /难过|累|烦|不舒服|想哭/.test(value)) return 'emotion';
  if (/能不能|可以吗|帮我|叫我|喊我|陪我|养我|照顾我/.test(value)) return 'request';
  return 'casual';
}

function isAmbiguousRecallQuery(text) {
  const value = String(text || '').replace(/\s/g, '');
  return /(?:那|这|上次)(?:一)?件事|那回事|那个事/.test(value)
    && !/吃|称呼|叫|答应|第一次|生日|工资|结婚|学校|专业|工作|直播|视频|舞蹈/.test(value);
}

function isSafeUncertainRecallReply(text) {
  return /不记得|没印象|不知道|记不清|哪件|哪次|哪个|具体点|说清楚|你指/.test(String(text || ''));
}

function detectTopic(text) {
  const value = String(text || '');
  const topics = [
    ['nickname', /称呼|叫我|喊我|外号|昵称/],
    ['relationship', /结婚|喜欢|爱你|男朋友|女朋友|养你|照顾你/],
    ['food', /吃|饭|火锅|寿喜烧|奶茶|蛋糕/],
    ['study_work', /论文|导师|工作|上班|学校|法学|考试/],
    ['health', /难受|不舒服|胃疼|头疼|生病|熬夜/],
  ];
  return topics.find(([, pattern]) => pattern.test(value))?.[0] || 'casual';
}

function detectFollowupRelation(text) {
  const value = String(text || '').trim();
  if (/^(?:嗯+|对(?:啊|呀|的|哦)?|没错|就是|确实|可不是|是的|好|好吧|行|知道了|ok|(?:.{0,4})?收到(?:了|啦)?)[！!。.]?$/i.test(value)) return 'confirm';
  if (/^(?:没有|没啊|哪有|才没有)[！!。.]?$/.test(value)) return 'deny';
  if (/^(?:那咋了|然后呢|所以呢|什么意思|啥意思|咋了)[？?。.]?$/.test(value)
      || /^那你(?:说说|讲讲|倒是说说)/.test(value)) return 'query';
  return '';
}

function detectReferents(text, lastAssistantClaim, dialogueAct = 'casual') {
  const value = String(text || '');
  const referents = {};
  if ((dialogueAct === 'followup' || /这|那|刚才|上一句|什么意思|咋了/.test(value)) && lastAssistantClaim) {
    referents.previousAssistant = lastAssistantClaim.slice(0, 160);
  }
  const relation = detectFollowupRelation(value);
  if (relation) referents.relation = relation;
  return referents;
}

const SCENE_PREDICATE_GROUPS = [
  /盯|看着|瞅|偷看|望着/,
  /抱|亲|摸|牵|搂|贴着|靠着/,
  /等着|催|追着|跟着|跑|走|过来|过去|坐着|站着|躺着/,
  /吃着|喝着|喂|做饭|睡觉|洗澡|上班|下班|直播/,
];

function hasUnsupportedSceneShift(state, reply) {
  const relation = state.referents?.relation;
  if (relation !== 'confirm' && relation !== 'deny') return false;
  const anchor = [
    state.referents?.previousAssistant,
    ...(state.messages || []).slice(-3).map(message => message.content),
    state.userMessage,
  ].filter(Boolean).join(' ');
  const text = String(reply || '');
  return SCENE_PREDICATE_GROUPS.some(pattern => pattern.test(text) && !pattern.test(anchor));
}

function hasIncompleteReplyFragment(reply) {
  const text = String(reply || '').trim();
  if (!text) return false;
  const danglingTail = text.match(/[\u3400-\u9fff]{2,}\s+([\u3400-\u9fff]{1,3})$/u);
  if (!danglingTail) return false;
  const tail = danglingTail[1];
  if ([...tail].length === 1) return !/[啊呀呢吧嘛哦哼诶欸呗啦咯哈嗯]/u.test(tail);
  return /^(?:你|我|他|她)?(?:对|会|要|能|把|被|在|跟|给|还|就|也|都|才|又)$/u.test(tail)
    || /^(?:因为|但是|可是|然后|如果|所以)$/u.test(tail);
}

function contextContinuityIssues(state, reply) {
  const issues = [];
  if (hasUnsupportedSceneShift(state, reply)) issues.push('unsupported_scene_shift');
  if (hasIncompleteReplyFragment(reply)) issues.push('incomplete_reply_fragment');
  return issues;
}

function contextRelevanceScore(state) {
  if (!state.finalReply) return 0;
  if (state.dialogueAct === 'recall') {
    return state.retrievedMemories.length > 0 || /不记得|没印象|不知道|记不清/.test(state.finalReply) ? 1 : 0.35;
  }
  if (state.dialogueAct === 'followup') {
    return state.referents.previousAssistant ? Math.max(0.5, similarity(state.referents.previousAssistant, state.finalReply)) : 0.25;
  }
  const lexical = similarity(state.userMessage, state.finalReply);
  return Math.min(1, 0.55 + lexical * 0.45);
}

function buildShadowReplyGraph({ memoryAdapter, checkpointer, normalizeReply, validateReply, rewriteReply, generateReply, finalizeReply: finalizeReplyHook } = {}) {
  if (!memoryAdapter) throw new Error('shadow graph memoryAdapter is required');
  if (!checkpointer) throw new Error('shadow graph checkpointer is required');
  const normalize = normalizeReply || (value => String(value || '').trim());

  const analyzeInput = state => {
    const lastAssistant = [...state.messages].reverse().find(message => message.role === 'assistant');
    const lastAssistantClaim = String(lastAssistant?.content || '').slice(0, 160);
    const dialogueAct = detectDialogueAct(state.userMessage);
    return {
      dialogueAct,
      currentTopic: detectTopic(state.userMessage),
      lastAssistantClaim,
      referents: detectReferents(state.userMessage, lastAssistantClaim, dialogueAct),
      nodeTrace: ['analyzeInput'],
    };
  };

  const updateEmotion = state => ({
    emotion: { ...state.emotion },
    nodeTrace: ['updateEmotion'],
  });

  const planMemoryRetrieval = state => {
    const ambiguousRecall = state.dialogueAct === 'recall' && isAmbiguousRecallQuery(state.userMessage);
    const required = !ambiguousRecall && (state.dialogueAct === 'recall' || state.currentTopic !== 'casual');
    return {
      memoryPlan: {
        required,
        includeRawEvidence: state.dialogueAct === 'recall' && !ambiguousRecall,
        reason: ambiguousRecall ? 'ambiguous_recall' : state.dialogueAct === 'recall' ? 'explicit_recall' : required ? `topic:${state.currentTopic}` : 'casual',
        dialogueAct: state.dialogueAct,
        topic: state.currentTopic,
      },
      nodeTrace: ['planMemoryRetrieval'],
    };
  };

  const retrieveMemory = state => ({
    retrievedMemories: memoryAdapter.retrieve(state.characterId, state.userMessage, state.memoryPlan),
    nodeTrace: ['retrieveMemory'],
  });

  const generateDraft = async state => {
    const generated = state.mode === 'main' && typeof generateReply === 'function'
      ? await generateReply(state, { rewrite: false })
      : state.rawReply || state.legacyReply || '';
    const draftReply = String(generated || '');
    return {
      rawReply: state.rawReply || draftReply,
      initialDraftReply: draftReply,
      draftReply,
      generationAttempts: state.generationAttempts + 1,
      nodeTrace: ['generateReply'],
    };
  };

  const validateGrounding = state => {
    const issues = [...state.validation.issues];
    const roleIsolation = state.retrievedMemories.every(item => item.characterId === state.characterId);
    if (!roleIsolation) issues.push('cross_character_memory');
    if (state.dialogueAct === 'recall' && state.retrievedMemories.length === 0
        && !isSafeUncertainRecallReply(state.draftReply)) {
      issues.push('unsupported_recall_claim');
    }
    for (const evidence of state.retrievedMemories.filter(item => (
      item.sourceType === 'memory_card' && item.score >= 8
    ))) {
      const hasRequiredFacts = evidence.requiredGroups.every(group =>
        group.some(term => state.draftReply.toLowerCase().includes(String(term).toLowerCase())),
      );
      if (!hasRequiredFacts) issues.push(`missing_required_fact:${evidence.sourceId}`);
      if (evidence.rejectPatterns.some(pattern => state.draftReply.includes(pattern))) {
        issues.push(`rejected_memory_claim:${evidence.sourceId}`);
      }
    }
    return {
      validation: { ...state.validation, pass: issues.length === 0, issues, roleIsolation },
      nodeTrace: ['validateGrounding'],
    };
  };

  const validateContextAndNovelty = state => {
    const issues = [...state.validation.issues];
    const recentReplies = state.messages.filter(message => message.role === 'assistant').slice(-6);
    const maximumSimilarity = recentReplies.reduce(
      (maximum, message) => Math.max(maximum, similarity(message.content, state.draftReply)),
      0,
    );
    const noveltyScore = 1 - maximumSimilarity;
    if (maximumSimilarity >= 0.82 && compact(state.draftReply).length >= 2) issues.push('near_duplicate_reply');
    if (!compact(state.draftReply)) issues.push('empty_reply');
    issues.push(...contextContinuityIssues(state, state.draftReply));
    if (typeof validateReply === 'function') {
      const external = validateReply(state) || { pass: true, reasons: [] };
      for (const reason of external.reasons || []) issues.push(`reply_policy:${reason}`);
    }
    const uniqueIssues = [...new Set(issues)];
    return {
      validation: {
        pass: uniqueIssues.length === 0,
        issues: uniqueIssues,
        roleIsolation: state.validation.roleIsolation,
        noveltyScore,
      },
      nodeTrace: ['validateContextAndNovelty'],
    };
  };

  const rewriteDraft = async state => {
    let rewritten;
    if (state.mode === 'main' && typeof generateReply === 'function') {
      rewritten = await generateReply(state, { rewrite: true });
    } else if (typeof rewriteReply === 'function') {
      rewritten = await rewriteReply(state);
    }
    return {
      draftReply: String(rewritten || state.legacyReply || state.draftReply),
      rewriteCount: state.rewriteCount + 1,
      generationAttempts: state.generationAttempts + (state.mode === 'main' ? 1 : 0),
      validation: { pass: true, issues: [], roleIsolation: true, noveltyScore: 1 },
      nodeTrace: ['rewriteReply'],
    };
  };

  const finalizeReply = async state => {
    const normalized = normalize(state.draftReply || state.legacyReply);
    const finalReply = typeof finalizeReplyHook === 'function'
      ? await finalizeReplyHook(state, normalized)
      : normalized;
    const finalText = String(finalReply || normalized);
    const issues = state.validation.issues.filter(issue => (
      issue !== 'empty_reply'
      && issue !== 'near_duplicate_reply'
      && issue !== 'unsupported_recall_claim'
      && !issue.startsWith('missing_required_fact:')
      && !issue.startsWith('rejected_memory_claim:')
      && !issue.startsWith('reply_policy:')
    ));
    const roleIsolation = state.retrievedMemories.every(item => item.characterId === state.characterId);
    if (!roleIsolation) issues.push('cross_character_memory');
    if (state.dialogueAct === 'recall' && state.retrievedMemories.length === 0
        && !isSafeUncertainRecallReply(finalText)) {
      issues.push('unsupported_recall_claim');
    }
    for (const evidence of state.retrievedMemories.filter(item => (
      item.sourceType === 'memory_card' && item.score >= 8
    ))) {
      const hasRequiredFacts = evidence.requiredGroups.every(group =>
        group.some(term => finalText.toLowerCase().includes(String(term).toLowerCase())),
      );
      if (!hasRequiredFacts) issues.push(`missing_required_fact:${evidence.sourceId}`);
      if (evidence.rejectPatterns.some(pattern => finalText.includes(pattern))) {
        issues.push(`rejected_memory_claim:${evidence.sourceId}`);
      }
    }
    const recentReplies = state.messages.filter(message => message.role === 'assistant').slice(-6);
    const maximumSimilarity = recentReplies.reduce(
      (maximum, message) => Math.max(maximum, similarity(message.content, finalText)),
      0,
    );
    if (maximumSimilarity >= 0.82 && compact(finalText).length >= 2) issues.push('near_duplicate_reply');
    if (!compact(finalText)) issues.push('empty_reply');
    issues.push(...contextContinuityIssues(state, finalText));
    if (typeof validateReply === 'function') {
      const external = validateReply({ ...state, draftReply: finalText, finalReply: finalText }) || { pass: true, reasons: [] };
      for (const reason of external.reasons || []) issues.push(`reply_policy:${reason}`);
    }
    const uniqueIssues = [...new Set(issues)];
    const blockedByQualityGate = uniqueIssues.length > 0;
    return {
      finalReply: blockedByQualityGate ? '' : finalText,
      validation: {
        pass: !blockedByQualityGate,
        issues: uniqueIssues,
        roleIsolation,
        noveltyScore: 1 - maximumSimilarity,
      },
      nodeTrace: ['finalizeReply'],
    };
  };

  const persistTurn = state => {
    const recentReplies = state.messages.filter(message => message.role === 'assistant').slice(-6);
    const maximumSimilarity = recentReplies.reduce(
      (maximum, message) => Math.max(maximum, similarity(message.content, state.finalReply)),
      0,
    );
    return {
      completedAt: Date.now(),
      metrics: {
        legacySimilarity: similarity(state.legacyReply, state.finalReply),
        contextRelevance: contextRelevanceScore(state),
        novelty: 1 - maximumSimilarity,
        lengthDelta: [...compact(state.finalReply)].length - [...compact(state.legacyReply)].length,
        memoryEvidenceCount: state.retrievedMemories.length,
        roleIsolation: state.validation.roleIsolation,
        rewriteCount: state.rewriteCount,
        generationAttempts: state.generationAttempts,
        blockedByQualityGate: !state.validation.pass && !state.finalReply,
        graphLatencyMs: Math.max(0, Date.now() - state.startedAt),
      },
      nodeTrace: ['persistTurn'],
    };
  };

  return new StateGraph(ReplyState)
    .addNode('analyzeInput', analyzeInput)
    .addNode('updateEmotion', updateEmotion)
    .addNode('planMemoryRetrieval', planMemoryRetrieval)
    .addNode('retrieveMemory', retrieveMemory)
    .addNode('generateReply', generateDraft)
    .addNode('validateGrounding', validateGrounding)
    .addNode('validateContextAndNovelty', validateContextAndNovelty)
    .addNode('rewriteReply', rewriteDraft)
    .addNode('finalizeReply', finalizeReply)
    .addNode('persistTurn', persistTurn)
    .addEdge(START, 'analyzeInput')
    .addEdge('analyzeInput', 'updateEmotion')
    .addEdge('updateEmotion', 'planMemoryRetrieval')
    .addEdge('planMemoryRetrieval', 'retrieveMemory')
    .addEdge('retrieveMemory', 'generateReply')
    .addEdge('generateReply', 'validateGrounding')
    .addEdge('validateGrounding', 'validateContextAndNovelty')
    .addConditionalEdges('validateContextAndNovelty', state => (
      state.validation.pass || state.rewriteCount >= 2 ? 'finalizeReply' : 'rewriteReply'
    ))
    .addEdge('rewriteReply', 'validateGrounding')
    .addEdge('finalizeReply', 'persistTurn')
    .addEdge('persistTurn', END)
    .compile({ checkpointer });
}

function createShadowReplyRuntime({
  repository,
  checkpointPath,
  mode = 'shadow',
  normalizeReply,
  validateReply,
  rewriteReply,
  generateReply,
  finalizeReply,
  retention: retentionOptions = {},
} = {}) {
  if (!checkpointPath) throw new Error('shadow graph checkpointPath is required');
  fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
  const memoryAdapter = createLangGraphMemoryAdapter({ repository });
  const checkpointer = SqliteSaver.fromConnString(checkpointPath);
  checkpointer.setup();
  const retention = createCheckpointRetention({ db: checkpointer.db, ...retentionOptions });
  retention.cleanup();
  let runsSinceCleanup = 0;
  const graph = buildShadowReplyGraph({
    memoryAdapter,
    checkpointer,
    normalizeReply,
    validateReply,
    rewriteReply,
    generateReply,
    finalizeReply,
  });

  async function run(input) {
    const requestId = String(input.requestId || `shadow-${Date.now()}`);
    const characterId = String(input.characterId || 'unknown');
    const threadId = String(input.threadId || `shadow:${characterId}:${requestId}`);
    const messages = (Array.isArray(input.messages) ? input.messages : [])
      .filter(message => message && (message.role === 'user' || message.role === 'assistant'))
      .slice(-10)
      .map(message => ({ role: message.role, content: String(message.content || '').slice(0, 500) }));
    const contextMessages = (Array.isArray(input.contextMessages) ? input.contextMessages : [])
      .filter(message => message && message.role === 'system')
      .slice(-8)
      .map(message => ({ role: 'system', content: String(message.content || '').slice(0, 1200) }));
    const result = await graph.invoke({
      requestId,
      characterId,
      threadId,
      mode: input.mode || mode,
      source: input.source || 'text',
      fast: Boolean(input.fast),
      messages,
      contextMessages,
      userMessage: String(input.userMessage || '').slice(0, 500),
      emotion: input.emotion && typeof input.emotion === 'object' ? { ...input.emotion } : {},
      rawReply: String(input.rawReply || '').slice(0, 500),
      legacyReply: String(input.legacyReply || '').slice(0, 500),
      startedAt: Number(input.startedAt || Date.now()),
      retrievedMemories: [],
      nodeTrace: [],
    }, { configurable: { thread_id: threadId } });
    retention.recordRun({ threadId, characterId, graphMode: input.mode || mode });
    runsSinceCleanup++;
    if (runsSinceCleanup >= Number(retentionOptions.cleanupEvery || 20)) {
      retention.cleanup();
      runsSinceCleanup = 0;
    }
    return result;
  }

  function getState(threadId) {
    return graph.getState({ configurable: { thread_id: threadId } });
  }

  function close() {
    if (checkpointer.db && typeof checkpointer.db.close === 'function' && checkpointer.db.open) {
      checkpointer.db.close();
    }
  }

  return {
    run,
    getState,
    close,
    cleanupCheckpoints: () => retention.cleanup(),
    checkpointStats: () => retention.stats(),
    graph,
    checkpointer,
    ReplyState,
  };
}

function createReplyRuntime(options = {}) {
  return createShadowReplyRuntime({ ...options, mode: 'main' });
}

module.exports = {
  ReplyState,
  buildShadowReplyGraph,
  createShadowReplyRuntime,
  createReplyRuntime,
  detectDialogueAct,
  detectFollowupRelation,
  contextContinuityIssues,
  detectTopic,
  similarity,
};
