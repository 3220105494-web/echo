'use strict';

const BREATH_BOUNDARIES = new Set(['，', '。', '！', '？', '；', '、', ',', '.', '!', '?', ';']);

function countSpokenUnits(value) {
  return Array.from(String(value || '')).filter(char => !BREATH_BOUNDARIES.has(char) && !/\s/u.test(char)).length;
}

function splitIntoBreathGroups(text, { minUnits = 7, maxUnits = 18 } = {}) {
  const value = String(text || '');
  if (!value) return [];
  const groups = [];
  let current = '';
  let units = 0;
  for (const char of Array.from(value)) {
    current += char;
    if (!BREATH_BOUNDARIES.has(char) && !/\s/u.test(char)) units += 1;
    const naturalBoundary = BREATH_BOUNDARIES.has(char) && units >= minUnits;
    const hardBoundary = units >= maxUnits;
    if (naturalBoundary || hardBoundary) {
      groups.push(current);
      current = '';
      units = 0;
    }
  }
  if (current) {
    if (groups.length && countSpokenUnits(current) <= 2) groups[groups.length - 1] += current;
    else groups.push(current);
  }
  return groups;
}

function createBackchannelPolicy({
  enabled = false,
  now = Date.now,
  random = Math.random,
  cooldownMs = 30000,
  minSpeakingMs = 5000,
  minPauseMs = 340,
  maxPauseMs = 720,
  probability = 0.3,
  phrases = ['嗯', '嗯', '嗯', '嗯嗯'],
} = {}) {
  let lastPlayedAt = -Infinity;
  const servedTurns = new Set();

  function consider(input = {}) {
    if (!enabled) return null;
    const turnId = String(input.turnId || 'unknown');
    if (servedTurns.has(turnId)) return null;
    if (input.utteranceComplete || input.assistantSpeaking || input.userInterrupted) return null;
    if (Number(input.speakingMs || 0) < minSpeakingMs) return null;
    const pauseMs = Number(input.pauseMs || 0);
    if (pauseMs < minPauseMs || pauseMs > maxPauseMs) return null;
    const timestamp = Number(now());
    if (timestamp - lastPlayedAt < cooldownMs) return null;
    const longTurnBonus = Math.min(0.22, Math.max(0, Number(input.speakingMs || 0) - 9000) / 30000);
    if (Number(random()) > Math.min(0.58, Number(probability) + longTurnBonus)) return null;
    const pool = phrases.filter(Boolean);
    if (!pool.length) return null;
    const index = Math.min(pool.length - 1, Math.max(0, Math.floor(Number(random()) * pool.length)));
    servedTurns.add(turnId);
    lastPlayedAt = timestamp;
    return { text: pool[index], kind: 'listening', duckingDb: -7 };
  }

  function resetTurn(turnId) {
    servedTurns.delete(String(turnId || 'unknown'));
  }

  return { consider, resetTurn };
}

module.exports = {
  countSpokenUnits,
  createBackchannelPolicy,
  splitIntoBreathGroups,
};
