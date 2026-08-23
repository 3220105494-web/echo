const fs = require('fs');
const path = require('path');

const EMOTIONS = ['happy', 'shy', 'sad', 'angry', 'coquettish', 'excited', 'playful', 'tender', 'moved', 'confused', 'calm', 'relaxed', 'worried', 'tired', 'annoyed', 'embarrassed', 'surprised', 'relieved'];
const EMOTION_LABEL = { happy:'开心', shy:'害羞', sad:'难过', angry:'生气', coquettish:'撒娇', excited:'兴奋', playful:'调皮', tender:'温柔', moved:'感动', confused:'困惑', calm:'平静', relaxed:'安心', worried:'担心', tired:'疲惫', annoyed:'不耐烦', embarrassed:'尴尬', surprised:'惊讶', relieved:'松了一口气' };
const EMOTION_EMOJI = { happy:'😊', shy:'🫣', sad:'😢', angry:'💢', coquettish:'🥺', excited:'🤩', playful:'😏', tender:'🌷', moved:'🥹', confused:'😵', calm:'😌', relaxed:'☺️', worried:'😟', tired:'😮‍💨', annoyed:'🙄', embarrassed:'😳', surprised:'😯', relieved:'😌' };

const TRANSITION = {
  calm:      { happy:4, shy:2, coquettish:1, relaxed:3, excited:1 },
  happy:     { happy:4, excited:3, playful:2, coquettish:2, calm:2, shy:1 },
  shy:       { shy:3, happy:2, embarrassed:2, tender:2, calm:2, coquettish:2, worried:1 },
  sad:       { calm:3, tender:2, worried:2, moved:1, shy:1, happy:1 },
  angry:     { annoyed:3, calm:3, sad:2, angry:2, confused:1, happy:1 },
  coquettish:{ coquettish:3, playful:2, happy:3, shy:2, excited:1 },
  excited:   { happy:4, surprised:2, playful:2, coquettish:2, calm:2, excited:2 },
  playful:   { playful:3, happy:3, coquettish:2, shy:1, calm:1 },
  tender:    { tender:3, moved:2, relaxed:2, coquettish:1, calm:2 },
  moved:     { tender:3, happy:2, relieved:2, shy:1, calm:2 },
  confused:  { confused:2, surprised:2, calm:3, shy:2, annoyed:1, happy:1 },
  relaxed:   { relaxed:4, calm:3, shy:2, happy:1, coquettish:1, relieved:2 },
  worried:   { worried:3, tender:2, calm:3, sad:2, confused:2, coquettish:1 },
  tired:     { tired:3, relaxed:3, calm:2, tender:1, sad:1 },
  annoyed:   { annoyed:3, angry:2, calm:3, tired:1, confused:1 },
  embarrassed:{ embarrassed:2, shy:3, playful:1, tender:2, calm:2 },
  surprised: { surprised:2, excited:2, confused:2, happy:2, calm:1 },
  relieved:  { relieved:3, relaxed:3, calm:2, happy:1, tender:1 },
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function createEmotionEngine({
  getRootDir,
  readMeta = () => ({}),
  getWeather = () => null,
  fsImpl = fs,
  random = Math.random,
  now = () => Date.now(),
  currentDate = () => new Date(),
} = {}) {
  if (typeof getRootDir !== 'function') throw new Error('emotion engine getRootDir is required');
  const states = {};

  function load(slug) {
    try {
      const file = path.join(getRootDir(), slug, 'data', 'emotion.json');
      if (fsImpl.existsSync(file)) {
        const value = JSON.parse(fsImpl.readFileSync(file, 'utf-8'));
        if (value.current && EMOTIONS.includes(value.current)) return value;
      }
    } catch (error) {}
    return null;
  }

  function save(slug, state) {
    try {
      const dir = path.join(getRootDir(), slug, 'data');
      fsImpl.mkdirSync(dir, { recursive: true });
      fsImpl.writeFileSync(path.join(dir, 'emotion.json'), JSON.stringify(state, null, 2), 'utf-8');
    } catch (error) {}
  }

  function getState(slug) {
    if (!states[slug]) {
      states[slug] = load(slug) || {
        current: 'calm', intensity: 0.5, warmth: 0.6,
        sentimentBuffer: [], interactionCount: 0, positiveCount: 0,
        turnsInMood: 0, previousMood: null, lastMoodChangeAt: now(), lastUpdate: now(),
      };
    }
    return states[slug];
  }

  function analyzeSentiment(text) {
    const pos = ['喜欢','爱','开心','好','棒','谢谢','想','美','可爱','哈哈','嘿嘿','嗯嗯','抱抱','亲','暖','甜','宝','乖','❤','😊','🥺','😘','✨','宝宝','亲亲','爱你','想你'];
    const neg = ['烦','累','难过','不开心','讨厌','滚','别','不想','生气','压力','痛苦','焦虑','无聊','随便','算了','骗','撒谎','分手'];
    let positive = 0;
    let negative = 0;
    for (const word of pos) if (String(text).includes(word)) positive++;
    for (const word of neg) if (String(text).includes(word)) negative++;
    if (positive + negative === 0) return 0.05;
    return (positive - negative) / (positive + negative + 1);
  }

  function detectTrigger(text) {
    const triggers = {
      excited: ['惊喜','礼物','出去玩','过来','见面','真的吗','哇'],
      shy: ['可爱','漂亮','喜欢','想你了','爱你','老婆','宝宝'],
      coquettish: ['抱抱','亲亲','撒娇','想要','陪我','不理','哄'],
      sad: ['分手','离开','不要你','不喜欢','讨厌你','累了'],
      angry: ['骗','撒谎','说实话','为什么','又这样'],
      worried: ['生病','加班','熬夜','不开心','难受','不舒服','胃疼','胃痛','头疼','没吃饭','没好好吃饭','累'],
      confused: ['什么意思','没听懂','听不懂','不明白'],
      happy: ['哈哈','好笑','有趣','开心','好玩'],
      playful: ['逗你','开玩笑','故意的','笨蛋','坏蛋','逗我'],
      tender: ['辛苦了','抱抱你','心疼','乖一点','照顾好自己'],
      moved: ['记得','还记得','你居然','感动','谢谢你一直'],
      tired: ['下班','好累','困死','睡觉','忙完了','疲惫'],
      annoyed: ['别闹','够了','无语','服了','真是的','一直问'],
      embarrassed: ['害羞','不好意思','别说了','不许看','被你说得'],
      surprised: ['什么','啊？','居然','真的假的','没想到'],
      relieved: ['还好','没事了','放心了','原来是','终于'],
    };
    for (const [emotion, words] of Object.entries(triggers)) {
      if (words.some(word => String(text).includes(word))) return emotion;
    }
    return null;
  }

  function sampleNext(state, timeBias, sentimentMods, directTrigger) {
    if (directTrigger && random() < 0.7) return directTrigger;
    const weights = {};
    for (const [emotion, weight] of Object.entries(TRANSITION[state.current] || {})) {
      let nextWeight = weight + (random() - 0.5) * 0.6;
      nextWeight += (timeBias[emotion] || 0) * 3;
      nextWeight += (sentimentMods[emotion] || 0) * 3;
      nextWeight += (1 - state.warmth) * 0.5 * (emotion === 'shy' || emotion === 'confused' ? 1 : 0);
      weights[emotion] = Math.max(0.05, nextWeight);
    }
    const total = Object.values(weights).reduce((sum, value) => sum + value, 0);
    let target = random() * total;
    let cumulative = 0;
    for (const [emotion, weight] of Object.entries(weights)) {
      cumulative += weight;
      if (target <= cumulative) return emotion;
    }
    return 'calm';
  }

  function update(slug, userText) {
    const state = getState(slug);
    const policy = readMeta(slug).emotion_policy || {};
    const inertia = clamp(Number(policy.inertia ?? 0.62), 0, 0.98);
    const minimumTurns = Math.max(0, Number(policy.minimum_turns_per_mood ?? 1));
    const smoothing = clamp(Number(policy.transition_smoothing ?? 0.3), 0.05, 0.8);
    state.interactionCount = (state.interactionCount || 0) + 1;
    state.turnsInMood = Number(state.turnsInMood || 0);

    const sentiment = analyzeSentiment(userText);
    const buffer = state.sentimentBuffer || [];
    buffer.push(sentiment);
    if (buffer.length > 10) buffer.shift();
    state.sentimentBuffer = buffer;
    const average = buffer.reduce((sum, value) => sum + value, 0) / buffer.length;
    if (sentiment > 0.3) state.positiveCount = (state.positiveCount || 0) + 1;
    state.warmth = clamp((state.warmth || 0.6) + sentiment * 0.02 + 0.001, 0.1, 1);

    const hour = currentDate().getHours();
    let timeBias = {};
    if (hour >= 6 && hour < 10) timeBias = { happy: 0.15, excited: 0.05 };
    else if (hour >= 18 && hour < 23) timeBias = { coquettish: 0.1, relaxed: 0.05 };
    else if (hour >= 23 || hour < 6) timeBias = { relaxed: 0.1, shy: 0.05, coquettish: 0.05 };

    let sentimentMods = {};
    if (average < -0.4) sentimentMods = { sad: 0.2, worried: 0.1, angry: 0.05 };
    else if (average > 0.5) sentimentMods = { happy: 0.15, excited: 0.1, coquettish: 0.05 };

    const trigger = detectTrigger(userText);
    if (trigger) state.lastDirectTrigger = { mood: trigger, at: now() };
    const previousMood = state.current || 'calm';
    const candidateMood = trigger || sampleNext(state, timeBias, sentimentMods, null);
    if (candidateMood !== previousMood) {
      const switchChance = trigger ? 1 : (state.turnsInMood < minimumTurns ? 0 : 1 - inertia);
      if (random() < switchChance) {
        state.previousMood = previousMood;
        state.current = candidateMood;
        state.turnsInMood = 0;
        state.lastMoodChangeAt = now();
      } else {
        state.current = previousMood;
        state.turnsInMood++;
      }
    } else {
      state.turnsInMood++;
    }

    const targetIntensity = clamp(0.5 + average * 0.3 + state.warmth * 0.2 + (trigger ? 0.2 : 0), 0.15, 1);
    state.intensity = clamp(state.intensity + (targetIntensity - state.intensity) * smoothing, 0.1, 1);
    state.lastUpdate = now();
    save(slug, state);
    return state;
  }

  function applyEnvironment(slug) {
    const state = getState(slug);
    const policy = readMeta(slug).emotion_policy || {};
    const shiftChance = clamp(Number(policy.environment_shift_chance ?? 0.2), 0, 1);
    const date = currentDate();
    const weather = getWeather();
    if (weather) {
      const description = String(weather.weatherDesc || '').toLowerCase();
      if ((description.includes('晴') || description.includes('sunny')) && random() < shiftChance) state.current = 'happy';
      if ((description.includes('雨') || description.includes('rain')) && random() < shiftChance) state.current = 'sad';
    }
    if ((date.getDay() === 0 || date.getDay() === 6) && random() < shiftChance * 0.75) state.current = 'relaxed';
    if ((date.getHours() >= 23 || date.getHours() < 5) && random() < shiftChance) state.current = 'calm';
    state.lastUpdate = now();
    save(slug, state);
  }

  function applyRandom(slug) {
    const state = getState(slug);
    if (now() - state.lastUpdate < 25 * 60 * 1000) return;
    const policy = readMeta(slug).emotion_policy || {};
    const driftChance = clamp(Number(policy.random_drift_chance ?? 0.1), 0, 1);
    if (random() < driftChance) {
      const adjacent = Object.keys(TRANSITION[state.current] || { calm: 1 });
      const next = adjacent[Math.floor(random() * adjacent.length)] || state.current;
      if (next !== state.current) {
        state.previousMood = state.current;
        state.current = next;
        state.turnsInMood = 0;
        state.lastMoodChangeAt = now();
      }
    }
    state.lastUpdate = now();
    save(slug, state);
  }

  return {
    EMOTIONS,
    EMOTION_LABEL,
    EMOTION_EMOJI,
    clamp,
    getState,
    save,
    update,
    getDominantMood: slug => getState(slug).current || 'calm',
    getLegacy: slug => {
      const state = getState(slug);
      return { current: state.current, intensity: state.intensity, warmth: state.warmth, happy: 50, angry: 5, sad: 10, calm: 20, lastUpdate: state.lastUpdate };
    },
    applyEnvironment,
    applyRandom,
    analyzeSentiment,
    detectTrigger,
  };
}

module.exports = { createEmotionEngine, EMOTIONS, EMOTION_LABEL, EMOTION_EMOJI, clamp };
