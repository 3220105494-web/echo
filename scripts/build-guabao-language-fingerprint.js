#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ROLE_DIR = path.join(ROOT, '.claude', 'skills', 'echo', 'echoes', 'guabao');
const HISTORY_FILE = path.join(ROLE_DIR, 'data', 'imported_history.json');
const STYLE_DIR = path.join(ROLE_DIR, 'knowledge', 'style');
const FINGERPRINT_FILE = path.join(STYLE_DIR, 'language-fingerprint.json');
const CARDS_FILE = path.join(STYLE_DIR, 'mood-style-cards.json');
const EXAMPLES_FILE = path.join(STYLE_DIR, 'real-examples.jsonl');
const REPORT_FILE = path.join(STYLE_DIR, 'validation-report.json');
const RUNTIME_FILE = path.join(ROLE_DIR, 'data', 'style-runtime.json');

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function charLength(value) {
  return [...clean(value).replace(/\s/g, '')].length;
}

function quantile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
}

function summarizeLengths(messages) {
  const values = messages.map(item => charLength(item.content)).sort((a, b) => a - b);
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    mean: Number((sum / Math.max(1, values.length)).toFixed(3)),
    p10: quantile(values, 0.1),
    p25: quantile(values, 0.25),
    p50: quantile(values, 0.5),
    p75: quantile(values, 0.75),
    p90: quantile(values, 0.9),
    p95: quantile(values, 0.95),
    max: values[values.length - 1] || 0,
    short_le_5_rate: Number((values.filter(value => value <= 5).length / Math.max(1, values.length)).toFixed(4)),
    medium_6_14_rate: Number((values.filter(value => value >= 6 && value <= 14).length / Math.max(1, values.length)).toFixed(4)),
    long_gt_20_rate: Number((values.filter(value => value > 20).length / Math.max(1, values.length)).toFixed(4)),
  };
}

function messageRates(messages) {
  const counts = {
    question_mark: 0,
    exclamation_mark: 0,
    ellipsis: 0,
    wave: 0,
    unicode_emoji: 0,
    bracket_emote: 0,
    laughter: 0,
    starts_with_filler: 0,
    terminal_period: 0,
    terminal_punctuation: 0,
    comma: 0,
  };
  for (const item of messages) {
    const text = clean(item.content);
    if (/[？?]/.test(text)) counts.question_mark++;
    if (/[！!]/.test(text)) counts.exclamation_mark++;
    if (/…|\.{3,}/.test(text)) counts.ellipsis++;
    if (/[～~]/.test(text)) counts.wave++;
    if (/[\u{1F300}-\u{1FAFF}]/u.test(text)) counts.unicode_emoji++;
    if (/\[[^\]]{1,10}\]/.test(text)) counts.bracket_emote++;
    if (/哈{2,}|笑鼠|笑死|好好笑/.test(text)) counts.laughter++;
    if (/^(嗯|唉|啊|哎|嘶|噗|我天|我靠|可恶)/.test(text)) counts.starts_with_filler++;
    if (/[。.]$/.test(text)) counts.terminal_period++;
    if (/[。！？!?…～~]$/.test(text)) counts.terminal_punctuation++;
    if (/[，,]/.test(text)) counts.comma++;
  }
  return Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, Number((value / Math.max(1, messages.length)).toFixed(4))]));
}

function topCounts(values, limit = 30, minimum = 2) {
  const counts = new Map();
  for (const value of values) {
    if (!value) continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= minimum)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .slice(0, limit)
    .map(([text, count]) => ({ text, count }));
}

function extractNgrams(messages, size, limit = 40) {
  const stop = new Set(['不是', '就是', '这个', '那个', '然后', '但是', '因为', '所以', '可以', '什么', '怎么', '还是', '没有', '一个', '一下', '已经', '真的']);
  const values = [];
  for (const item of messages) {
    const text = clean(item.content).replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, '');
    const chars = [...text];
    for (let index = 0; index <= chars.length - size; index++) {
      const gram = chars.slice(index, index + size).join('');
      if (!stop.has(gram) && !/^\d+$/.test(gram)) values.push(gram);
    }
  }
  return topCounts(values, limit, 5);
}

function classifyMood(text) {
  const value = clean(text);
  if (/不要|不可以|不行|别|闭嘴|越界|冒犯|烦|生气|我服了|^？$/.test(value)) return 'reject_or_angry';
  if (/难过|哭|呜|崩溃|破防|命苦|绝望|倒霉/.test(value)) return 'sad_or_stressed';
  if (/怎么了|没关系|加油|注意|记得|休息|感冒|着凉|压力|累不累|吃饭了吗/.test(value)) return 'care_or_worried';
  if (/哈哈|笑鼠|好好笑|太好笑|开心|好可爱|哇哦|嘿嘿/.test(value)) return 'happy';
  if (/论文|导师|工作|上班|教培|法学|博士|求职|简历/.test(value)) return 'study_or_work';
  if (/吃|火锅|薯条|蛋糕|奶茶|牛油果|寿喜烧|好吃/.test(value)) return 'food';
  return 'calm';
}

function burstStats(messages) {
  const bursts = [];
  let current = 0;
  let previous = null;
  for (const item of messages) {
    const time = Number(item.timestamp || 0);
    if (previous && previous.role === 'assistant' && item.role === 'assistant' && time - Number(previous.timestamp || 0) <= 120000) {
      current++;
    } else {
      if (current) bursts.push(current);
      current = item.role === 'assistant' ? 1 : 0;
    }
    previous = item;
  }
  if (current) bursts.push(current);
  bursts.sort((a, b) => a - b);
  return {
    count: bursts.length,
    mean: Number((bursts.reduce((a, b) => a + b, 0) / Math.max(1, bursts.length)).toFixed(3)),
    p50: quantile(bursts, 0.5),
    p75: quantile(bursts, 0.75),
    p90: quantile(bursts, 0.9),
    multi_message_rate: Number((bursts.filter(value => value > 1).length / Math.max(1, bursts.length)).toFixed(4)),
  };
}

function responseDelayStats(messages) {
  const delays = [];
  for (let index = 1; index < messages.length; index++) {
    const current = messages[index];
    const previous = messages[index - 1];
    if (current.role !== 'assistant' || previous.role !== 'user') continue;
    const seconds = (Number(current.timestamp || 0) - Number(previous.timestamp || 0)) / 1000;
    if (seconds >= 0 && seconds <= 3600) delays.push(seconds);
  }
  delays.sort((a, b) => a - b);
  return {
    count: delays.length,
    p25_seconds: quantile(delays, 0.25),
    p50_seconds: quantile(delays, 0.5),
    p75_seconds: quantile(delays, 0.75),
    p90_seconds: quantile(delays, 0.9),
  };
}

function moodSummaries(messages) {
  const groups = {};
  for (const item of messages) {
    const mood = classifyMood(item.content);
    if (!groups[mood]) groups[mood] = [];
    groups[mood].push(item);
  }
  return Object.fromEntries(Object.entries(groups).map(([mood, items]) => [mood, {
    count: items.length,
    share: Number((items.length / Math.max(1, messages.length)).toFixed(4)),
    length: summarizeLengths(items),
    rates: messageRates(items),
    common_exact: topCounts(items.map(item => clean(item.content)), 12, 2),
  }]));
}

function representativeExamples(messages, perMood = 18) {
  const grouped = {};
  for (const item of messages) {
    const mood = classifyMood(item.content);
    if (!grouped[mood]) grouped[mood] = [];
    grouped[mood].push(item);
  }
  const examples = [];
  for (const [mood, items] of Object.entries(grouped)) {
    const eligible = items.filter(item => {
      const length = charLength(item.content);
      return length >= 2 && length <= 28 && !/\b(?:wxid|http|https)\b/i.test(item.content);
    });
    const step = Math.max(1, Math.floor(eligible.length / perMood));
    for (let index = Math.floor(step / 2); index < eligible.length && examples.filter(item => item.mood === mood).length < perMood; index += step) {
      const item = eligible[index];
      examples.push({
        mood,
        sourceId: item.sourceId || null,
        timestamp: item.timestamp,
        text: clean(item.content),
        length: charLength(item.content),
      });
    }
  }
  return examples;
}

function validationReport(train, holdout) {
  const trainLength = summarizeLengths(train);
  const holdoutLength = summarizeLengths(holdout);
  const trainRates = messageRates(train);
  const holdoutRates = messageRates(holdout);
  const rateDelta = {};
  for (const key of Object.keys(trainRates)) rateDelta[key] = Number(Math.abs(trainRates[key] - holdoutRates[key]).toFixed(4));
  return {
    train_count: train.length,
    holdout_count: holdout.length,
    chronological_split: 0.8,
    length: { train: trainLength, holdout: holdoutLength, median_delta: Math.abs(trainLength.p50 - holdoutLength.p50) },
    rates: { train: trainRates, holdout: holdoutRates, absolute_delta: rateDelta },
  };
}

function main() {
  const all = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  const guabao = all.filter(item => item.role === 'assistant' && clean(item.content));
  if (!guabao.length) throw new Error('No Guabao messages found');
  const splitAt = Math.floor(guabao.length * 0.8);
  const train = guabao.slice(0, splitAt);
  const holdout = guabao.slice(splitAt);

  fs.mkdirSync(STYLE_DIR, { recursive: true });
  const exact = topCounts(train.map(item => clean(item.content)), 60, 3);
  const bracketEmotes = topCounts(train.flatMap(item => clean(item.content).match(/\[[^\]]{1,10}\]/g) || []), 30, 2);
  const particles = ['啊', '呀', '呢', '吧', '嘛', '啦', '嗷', '捏', '呗', '诶', '哦', '嗯', '唉', '哼', '嘶', '噗', '可恶', '笑鼠', '我服了', '我靠', '我天', '我天呢', '素'];
  const particleCounts = particles.map(text => ({ text, count: train.reduce((sum, item) => sum + (clean(item.content).split(text).length - 1), 0) }))
    .filter(item => item.count >= 3).sort((a, b) => b.count - a.count);

  const fingerprint = {
    version: 1,
    role: 'guabao',
    generated_at: new Date().toISOString(),
    source: 'data/imported_history.json',
    source_guabao_text_count: guabao.length,
    training_count: train.length,
    holdout_count: holdout.length,
    length: summarizeLengths(train),
    rates: messageRates(train),
    burst: burstStats(all),
    response_delay: responseDelayStats(all),
    common_exact: exact,
    common_particles: particleCounts,
    bracket_emotes: bracketEmotes,
    common_bigrams: extractNgrams(train, 2, 50),
    common_trigrams: extractNgrams(train, 3, 50),
    mood_profiles: moodSummaries(train),
    runtime_limits: {
      default_target_chars: [summarizeLengths(train).p25, summarizeLengths(train).p90],
      hard_soft_cap_chars: Math.max(24, summarizeLengths(train).p95 + 8),
      max_ellipsis_per_message: 1,
      max_wave_per_message: 1,
      nickname_cooldown_turns: 4,
      opener_cooldown_turns: 10,
      catchphrase_cooldown_turns: 8,
      unicode_emoji_probability: messageRates(train).unicode_emoji,
      bracket_emote_probability: messageRates(train).bracket_emote,
    },
  };

  const moodCards = Object.fromEntries(Object.entries(fingerprint.mood_profiles).map(([mood, profile]) => [mood, {
    target_chars: [profile.length.p25, Math.max(profile.length.p75, profile.length.p25 + 2)],
    soft_max_chars: Math.max(profile.length.p90, 12),
    question_probability: profile.rates.question_mark,
    exclamation_probability: profile.rates.exclamation_mark,
    laughter_probability: profile.rates.laughter,
    emoji_probability: profile.rates.unicode_emoji,
    common_short_replies: profile.common_exact.slice(0, 8).map(item => item.text),
  }]));

  const examples = representativeExamples(train);
  const report = validationReport(train, holdout);
  fs.writeFileSync(FINGERPRINT_FILE, JSON.stringify(fingerprint, null, 2), 'utf8');
  fs.writeFileSync(CARDS_FILE, JSON.stringify({ version: 1, role: 'guabao', generated_at: fingerprint.generated_at, cards: moodCards }, null, 2), 'utf8');
  fs.writeFileSync(EXAMPLES_FILE, examples.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8');
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2), 'utf8');
  if (!fs.existsSync(RUNTIME_FILE)) {
    fs.writeFileSync(RUNTIME_FILE, JSON.stringify({ version: 1, recent_openers: [], recent_catchphrases: [], recent_nicknames: [], recent_lengths: [], recent_exact_replies: [], recent_response_modes: [], recent_memory_fallbacks: {}, updated_at: null }, null, 2), 'utf8');
  }
  console.log(JSON.stringify({
    ok: true,
    sourceCount: guabao.length,
    trainingCount: train.length,
    holdoutCount: holdout.length,
    fingerprint: path.relative(ROOT, FINGERPRINT_FILE),
    examples: examples.length,
    validation: report,
  }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}
