'use strict';

const { pinyin } = require('pinyin-pro');

const COMMON_ASR_EQUIVALENTS = new Map([
  ['嗯哼', '嗯哼'],
  ['恩哼', '嗯哼'],
  ['哈哈哈', '哈哈哈'],
]);

function normalizeVoiceText(value) {
  const normalized = String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .replace(/儿(?=$|[呢呀啊嘛啦])/g, '')
    .trim();
  return COMMON_ASR_EQUIVALENTS.get(normalized) || normalized;
}

function levenshteinDistance(left, right) {
  const a = Array.from(left || '');
  const b = Array.from(right || '');
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

function normalizeVoicePhonetics(value) {
  const normalized = normalizeVoiceText(value);
  if (!normalized) return '';
  return pinyin(normalized, {
    toneType: 'none',
    type: 'array',
    nonZh: 'consecutive',
  }).join('');
}

function getMinimumSimilarity(expectedLength) {
  if (expectedLength <= 2) return 1;
  if (expectedLength <= 4) return 0.75;
  if (expectedLength <= 8) return 0.8;
  if (expectedLength <= 20) return 0.72;
  return 0.68;
}

function evaluateVoiceTextConsistency(expectedText, transcript) {
  const expected = normalizeVoiceText(expectedText);
  const actual = normalizeVoiceText(transcript);
  if (!expected) {
    return { accepted: false, similarity: 0, expected, transcript: actual, reason: 'empty_expected_text' };
  }
  if (!actual) {
    return { accepted: false, similarity: 0, expected, transcript: actual, reason: 'empty_transcript' };
  }

  const expectedLength = Array.from(expected).length;
  const actualLength = Array.from(actual).length;
  const distance = levenshteinDistance(expected, actual);
  const characterSimilarity = 1 - (distance / Math.max(expectedLength, actualLength));
  const expectedPhonetics = normalizeVoicePhonetics(expected);
  const actualPhonetics = normalizeVoicePhonetics(actual);
  const phoneticDistance = levenshteinDistance(expectedPhonetics, actualPhonetics);
  const phoneticSimilarity = 1 - (
    phoneticDistance / Math.max(Array.from(expectedPhonetics).length, Array.from(actualPhonetics).length, 1)
  );
  let similarity = Math.max(characterSimilarity, phoneticSimilarity);
  if (actual.includes(expected) || expected.includes(actual) && actualLength >= Math.ceil(expectedLength * 0.8)) {
    similarity = Math.max(similarity, Math.min(expectedLength, actualLength) / Math.max(expectedLength, actualLength));
  }
  similarity = Math.max(0, Math.min(1, Number(similarity.toFixed(3))));

  const lengthRatio = Math.min(expectedLength, actualLength) / Math.max(expectedLength, actualLength);
  const minimumSimilarity = getMinimumSimilarity(expectedLength);
  const accepted = similarity >= minimumSimilarity && lengthRatio >= 0.55;
  return {
    accepted,
    similarity,
    minimumSimilarity,
    lengthRatio: Number(lengthRatio.toFixed(3)),
    distance,
    characterSimilarity: Number(Math.max(0, characterSimilarity).toFixed(3)),
    phoneticSimilarity: Number(Math.max(0, phoneticSimilarity).toFixed(3)),
    expected,
    transcript: actual,
    reason: accepted ? null : 'semantic_mismatch',
  };
}

module.exports = {
  evaluateVoiceTextConsistency,
  getMinimumSimilarity,
  levenshteinDistance,
  normalizeVoiceText,
  normalizeVoicePhonetics,
};
