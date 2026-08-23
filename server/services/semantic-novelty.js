const CONCEPTS = [
  ['surprise', /真的假的|真的吗|真哒|不会吧|这么厉害|这么牛/],
  ['acknowledge', /知道了|好滴|好吧|行吧|嗯嗯|收到|明白了/],
  ['concern', /怎么啦|咋啦|咋了|没事吧|还好吗|别难过|别哭/],
  ['refuse', /不叫|不要|没门|想得美|少做梦|才不要/],
  ['present', /我在|在呀|在呢|在的|这儿呢/],
  ['affection', /想你|喜欢你|爱你|抱抱|亲亲/],
  ['encourage', /加油|可以的|你能行|慢慢来|别急/],
];

function normalize(value) {
  let text = String(value || '').toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/g, '');
  text = text.replace(/(呀|啊|啦|呢|哦|嘛|吧|诶|欸|呐)+$/g, '');
  for (const [name, pattern] of CONCEPTS) text = text.replace(pattern, `<${name}>`);
  return text;
}

function grams(value, size) {
  const text = normalize(value);
  const output = new Set();
  if (!text) return output;
  if (text.length <= size) {
    output.add(text);
    return output;
  }
  for (let index = 0; index <= text.length - size; index++) output.add(text.slice(index, index + size));
  return output;
}

function jaccard(left, right) {
  if (!left.size && !right.size) return 1;
  if (!left.size || !right.size) return 0;
  let overlap = 0;
  for (const item of left) if (right.has(item)) overlap++;
  return overlap / (left.size + right.size - overlap);
}

function concepts(value) {
  const text = String(value || '');
  return new Set(CONCEPTS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name));
}

function semanticSimilarity(left, right) {
  const a = normalize(left);
  const b = normalize(right);
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  const bigram = jaccard(grams(left, 2), grams(right, 2));
  const unigram = jaccard(grams(left, 1), grams(right, 1));
  const leftConcepts = concepts(left);
  const rightConcepts = concepts(right);
  const conceptScore = leftConcepts.size && rightConcepts.size ? jaccard(leftConcepts, rightConcepts) : 0;
  return Math.min(1, Math.max(bigram, unigram * 0.72, conceptScore * 0.9));
}

function maximumRecentSimilarity(candidate, recentReplies) {
  return (recentReplies || []).reduce(
    (maximum, reply) => Math.max(maximum, semanticSimilarity(candidate, reply)),
    0,
  );
}

function fallbackPool(dialogueAct, userMessage) {
  if (dialogueAct === 'emotion') return ['怎么啦', '抱一下', '我听着呢', '别难过呀'];
  if (dialogueAct === 'request' && /叫我|喊我/.test(userMessage)) return ['不叫', '你想得美', '少做梦', '才不要'];
  if (dialogueAct === 'followup') return ['就刚说的呀', '你接着说', '我听着呢', '然后呢'];
  if (/在吗|在不在/.test(userMessage)) return ['在呀', '咋了', '说吧', '嗯哼'];
  return ['嗯哼', '然后呢', '你接着说', '好呀'];
}

function ensureNovelReply({ candidate, recentReplies = [], dialogueAct = 'casual', userMessage = '', threshold = 0.82 } = {}) {
  if (maximumRecentSimilarity(candidate, recentReplies) < threshold) return candidate;
  const available = fallbackPool(dialogueAct, userMessage)
    .filter(reply => maximumRecentSimilarity(reply, recentReplies) < threshold);
  return available[0] || candidate;
}

module.exports = {
  normalizeSemanticText: normalize,
  semanticSimilarity,
  maximumRecentSimilarity,
  ensureNovelReply,
};
