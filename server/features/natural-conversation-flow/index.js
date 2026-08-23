'use strict';

const EMOTION_PROFILES = Object.freeze({
  tired:       { continuation: 0.18, delay: [1800, 3500], lengths: [0.78, 0.21, 0.01] },
  sad:         { continuation: 0.30, delay: [1200, 2600], lengths: [0.60, 0.35, 0.05] },
  neutral:     { continuation: 0.42, delay: [650, 1450], lengths: [0.50, 0.40, 0.10] },
  worried:     { continuation: 0.55, delay: [800, 1800], lengths: [0.35, 0.50, 0.15] },
  happy:       { continuation: 0.58, delay: [400, 950], lengths: [0.60, 0.34, 0.06] },
  angry:       { continuation: 0.62, delay: [300, 800], lengths: [0.82, 0.17, 0.01] },
  coquettish:  { continuation: 0.66, delay: [550, 1200], lengths: [0.70, 0.27, 0.03] },
  excited:     { continuation: 0.76, delay: [250, 650], lengths: [0.74, 0.24, 0.02] },
});

const MOOD_ALIASES = Object.freeze({
  calm: 'neutral',
  relaxed: 'neutral',
  tender: 'happy',
  moved: 'happy',
  relieved: 'happy',
  shy: 'coquettish',
  playful: 'coquettish',
  annoyed: 'angry',
  embarrassed: 'worried',
  confused: 'worried',
  surprised: 'excited',
});

const CIRCUIT_BREAKER_BUBBLES = 12;
const ACTIVE_WINDOW_MS = 45_000;

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function randomBetween(random, minimum, maximum) {
  return Math.round(minimum + clamp(Number(random()) || 0, 0, 1) * (maximum - minimum));
}

function normalizeMood(mood) {
  const key = String(mood || '').trim().toLowerCase();
  return EMOTION_PROFILES[key] ? key : MOOD_ALIASES[key] || 'neutral';
}

function classifyLength(text) {
  const length = [...String(text || '').replace(/\s/g, '')].length;
  if (length <= 8) return 'short';
  if (length <= 22) return 'medium';
  return 'long';
}

function inputQuietWindow(text, random = Math.random) {
  const value = String(text || '').trim();
  if (/等下|等等|我还没说完|先别回|我跟你说|还有(?:呢|啊|，|,|$)/.test(value)) return 6_000;
  const looksIncomplete = /[，,、：:]$/.test(value)
    || /(?:因为|但是|可是|然后|所以|如果|而且|就是|我觉得|等我)$/.test(value);
  if (looksIncomplete) return randomBetween(random, 3_000, 6_000);
  return randomBetween(random, 1_200, 2_400);
}

function createConversationInbox({ now = Date.now, random = Math.random } = {}) {
  const pending = [];
  const seenIds = new Set();
  let revision = 0;
  let dueAt = 0;
  let lastReceivedAt = 0;

  function receive(message) {
    const text = String(message?.text ?? message?.content ?? '').trim();
    const timestamp = Number(message?.timestamp) || now();
    const id = String(message?.id || `local-${timestamp}-${revision + 1}`);
    if (!text || seenIds.has(id)) {
      return { accepted: false, revision, dueAt };
    }
    seenIds.add(id);
    pending.push({ ...message, id, text, content: text, timestamp });
    revision += 1;
    lastReceivedAt = timestamp;
    dueAt = timestamp + inputQuietWindow(text, random);
    return { accepted: true, revision, dueAt };
  }

  function acknowledge(ids) {
    const accepted = new Set((ids || []).map(String));
    if (!accepted.size) return 0;
    let removed = 0;
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      if (accepted.has(String(pending[index].id))) {
        pending.splice(index, 1);
        removed += 1;
      }
    }
    return removed;
  }

  function snapshot() {
    return {
      revision,
      dueAt,
      lastReceivedAt,
      active: pending.length > 0 && (now() - lastReceivedAt) <= ACTIVE_WINDOW_MS,
      messages: pending.map(message => ({ ...message })),
    };
  }

  return { receive, acknowledge, snapshot };
}

function splitIntentUnits(reply, burstMessages = []) {
  const source = [reply, ...(Array.isArray(burstMessages) ? burstMessages : [])]
    .map(value => String(value || '').trim())
    .filter(Boolean)
    .join('\n\n');
  if (!source) return [];
  const explicit = source.split(/\n\s*\n+/).map(value => value.trim()).filter(Boolean);
  if (explicit.length > 1) return explicit;
  const sentences = source.match(/[^。！？!?；;]+[。！？!?；;]?/g)
    ?.map(value => value.trim())
    .filter(Boolean) || [source];
  if (sentences.length > 1 && sentences.length <= CIRCUIT_BREAKER_BUBBLES) return sentences;
  return [source];
}

function textSimilarity(left, right) {
  const a = new Set([...String(left || '').replace(/[\s，。！？!?]/g, '')]);
  const b = new Set([...String(right || '').replace(/[\s，。！？!?]/g, '')]);
  if (!a.size || !b.size) return 0;
  let overlap = 0;
  for (const char of a) if (b.has(char)) overlap += 1;
  return overlap / Math.max(a.size, b.size);
}

function inferSemanticRole(text, index) {
  if (index === 0) return 'response';
  const value = String(text || '').trim();
  if (/[？?]$/.test(value)) return 'question';
  if (/^(?:哈哈+|嘿嘿+|哼+|呜+|啊+|呀+|诶+|欸+|救命|笑死)/.test(value)) return 'emotional_aside';
  return 'supplement';
}

function createReplyPlan({ reply, burstMessages, mood, random = Math.random } = {}) {
  const normalizedMood = normalizeMood(mood);
  const profile = EMOTION_PROFILES[normalizedMood];
  const candidates = splitIntentUnits(reply, burstMessages).slice(0, CIRCUIT_BREAKER_BUBBLES);
  if (!candidates.length) {
    return { mood: normalizedMood, bubbles: [], circuitBreaker: false };
  }

  let count = 1;
  let continuation = profile.continuation;
  while (count < candidates.length) {
    const novelty = textSimilarity(candidates[count - 1], candidates[count]);
    const contentMultiplier = novelty >= 0.72 ? 0.65 : 1.25;
    if (random() >= Math.min(0.98, continuation * contentMultiplier)) break;
    count += 1;
    continuation *= 0.78;
  }

  const selected = candidates.slice(0, count);
  const bubbles = selected.map((text, index) => {
    const lengthKind = classifyLength(text);
    let delayMs = randomBetween(random, profile.delay[0], profile.delay[1]);
    if (index > 0 && classifyLength(selected[index - 1]) === 'long') {
      delayMs += randomBetween(random, 400, 900);
    }
    return {
      index,
      text,
      lengthKind,
      delayMs,
      semanticRole: inferSemanticRole(text, index),
    };
  });

  return {
    mood: normalizedMood,
    bubbles,
    candidateCount: candidates.length,
    circuitBreaker: splitIntentUnits(reply, burstMessages).length > CIRCUIT_BREAKER_BUBBLES,
    profile: {
      continuation: profile.continuation,
      lengths: [...profile.lengths],
      delay: [...profile.delay],
    },
  };
}

function createDeliverySession({ revision, plan } = {}) {
  const bubbles = Array.isArray(plan?.bubbles) ? plan.bubbles.map(item => ({ ...item })) : [];
  let cursor = 0;
  let deliveredCount = 0;
  let cancelled = false;

  function next(currentRevision) {
    if (cancelled || Number(currentRevision) !== Number(revision)) {
      cancelled = true;
      cursor = bubbles.length;
      return { done: true, cancelled: true, bubble: null };
    }
    if (cursor >= bubbles.length) return { done: true, cancelled: false, bubble: null };
    const bubble = bubbles[cursor];
    cursor += 1;
    deliveredCount += 1;
    return { done: false, cancelled: false, bubble: { ...bubble } };
  }

  function cancel() {
    cancelled = true;
    cursor = bubbles.length;
  }

  function status() {
    return {
      revision,
      cancelled,
      deliveredCount,
      remainingCount: cancelled ? 0 : Math.max(0, bubbles.length - cursor),
    };
  }

  return { next, cancel, status };
}

module.exports = {
  ACTIVE_WINDOW_MS,
  CIRCUIT_BREAKER_BUBBLES,
  EMOTION_PROFILES,
  classifyLength,
  createConversationInbox,
  createDeliverySession,
  createReplyPlan,
  inputQuietWindow,
  normalizeMood,
  splitIntentUnits,
  textSimilarity,
};
