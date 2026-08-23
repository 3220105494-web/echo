/**
 * 灵犀 Chat Server v2
 * =================
 * 新功能：
 *  1. 时间感知 — system prompt 注入当前精确时间
 *  2. 天气感知 — wttr.in 免费 API，启动+每小时刷新
 *  3. 用户头像 — 上传/更换/显示
 *  4. AI 主动消息 — DeepSeek 生成上下文相关的主动消息
 *  5. 自然对话结束 — AI 判断对话是否结束，可不回 + 延迟回
 *  6. 增强生活引擎 — 实时随机事件
 *  7. 记忆学习优化 — 更频繁提取(3条/次)
 *
 * 启动：node chat-server.js
 * 访问：http://localhost:3466
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createChatTrace } = require('./core/chat-trace');
const { createLlmProvider } = require('./providers/llm-provider');
const { createCharacterMemoryRepository } = require('./repositories/character-memory-repository');
const { createEmotionEngine } = require('./services/emotion-engine');
const { createReplyQualityPolicy } = require('./services/reply-quality-policy');
const { createVoicePlanner } = require('./services/voice-planner');
const { createVoiceProviderRuntime } = require('./audio/voice-provider-runtime');
const { evaluateVoiceTextConsistency } = require('./services/voice-text-consistency');
const { evaluateVoiceDuration, readWavInfo } = require('./services/voice-audio-quality');
const { createShadowReplyRuntime, createReplyRuntime } = require('./graphs/reply-graph');
const { ensureNovelReply } = require('./services/semantic-novelty');
const { createQualityGateFallback } = require('./services/quality-gate-fallback');
const {
  createReplyPlan,
  splitIntentUnits,
} = require('./features/natural-conversation-flow');

const CHAT_TRACE_FILE = process.env.ECHO_CHAT_TRACE_FILE
  || path.join(__dirname, '..', '.codex_tmp', 'logs', 'chat-trace.jsonl');
const chatTrace = createChatTrace({ filePath: CHAT_TRACE_FILE });
const appendChatTrace = entry => chatTrace.append(entry);
let emotionEngine = null;

try {
  const dotenv = require('dotenv');
  dotenv.config({ path: path.join(__dirname, '..', '.env') });
  dotenv.config({ path: path.join(__dirname, '..', '.env.local'), override: true });
} catch (e) {}

// 工具/资源路径（兼容开发 + 打包）
function resolveToolPath(relativePath) {
  const dev = path.join(__dirname, '..', '.claude', 'skills', 'echo', relativePath);
  if (fs.existsSync(dev)) return dev;
  const prod = path.join(__dirname, '.claude', 'skills', 'echo', relativePath);
  if (fs.existsSync(prod)) return prod;
  return dev; // fallback
}
const memoryExtractor = require(resolveToolPath('tools/memory_extractor.js'));
const lifeEngine = require(resolveToolPath('tools/life_engine.js'));

const PORT = Number(
  process.env.ECHO_ISOLATED_SERVER_PORT
  || process.env.ECHO_SERVER_PORT
  || process.env.PORT
  || 3466,
);
global.serverPort = PORT;
const SERVER_STARTED_AT = Date.now();

const ASR_PROVIDER = String(process.env.ASR_PROVIDER || 'local_whisper').trim().toLowerCase();
const LLM_PROVIDER = String(process.env.LLM_PROVIDER || 'deepseek').trim().toLowerCase();
const VOICE_LLM_PROVIDER = String(process.env.VOICE_LLM_PROVIDER || LLM_PROVIDER).trim().toLowerCase();
const TTS_PROVIDER = String(process.env.TTS_PROVIDER || 'hybrid').trim().toLowerCase();
const SPEECH_STACK_MODE = String(process.env.SPEECH_STACK_MODE || 'local_first').trim().toLowerCase();
const EDGE_TTS_WORKER_ENABLED = process.env.ECHO_EDGE_TTS_WORKER === '1';
const VOLCENGINE_APP_ID = process.env.VOLCENGINE_APP_ID || process.env.VOLC_APP_ID || '';
const VOLCENGINE_ACCESS_TOKEN = process.env.VOLCENGINE_ACCESS_TOKEN || process.env.VOLCENGINE_ACCESS_KEY || process.env.VOLC_ACCESS_TOKEN || process.env.VOLC_ACCESS_KEY || '';
const VOLCENGINE_SECRET_KEY = process.env.VOLCENGINE_SECRET_KEY || process.env.VOLCENGINE_ACCESS_SECRET || process.env.VOLC_SECRET_KEY || process.env.VOLC_ACCESS_SECRET || '';
const VOLCENGINE_ASR_RESOURCE_ID = process.env.VOLCENGINE_ASR_RESOURCE_ID || process.env.VOLC_ASR_RESOURCE_ID || 'volc.bigasr.sauc.duration';
const VOLCENGINE_ASR_WS_URL = process.env.VOLCENGINE_ASR_WS_URL || process.env.VOLC_ASR_WS_URL || 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel';
const VOLCENGINE_TTS_RESOURCE_ID = process.env.VOLCENGINE_TTS_RESOURCE_ID || process.env.VOLC_TTS_RESOURCE_ID || 'seed-tts-2.0';
const VOLCENGINE_TTS_URL = process.env.VOLCENGINE_TTS_URL || process.env.VOLC_TTS_URL || 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
const VOLCENGINE_TTS_WS_URL = process.env.VOLCENGINE_TTS_WS_URL || process.env.VOLC_TTS_WS_URL || 'wss://openspeech.bytedance.com/api/v3/tts/unidirectional/stream';
const VOLCENGINE_TTS_VOICE_TYPE = process.env.VOLCENGINE_TTS_VOICE_TYPE || process.env.VOLC_TTS_VOICE_TYPE || '';

// ========== 记忆提取配置（3条触发，更快反馈） ==========
const MEMORY_EXTRACT_INTERVAL = 3;
let userMessageCount = 0;
let isExtracting = false;
let conversationBuffer = [];

// ========== 语音包匹配 ==========
function matchPrerecordedVoice(slug, text) {
  const voiceDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice');
  if (!fs.existsSync(voiceDir)) return null;
  const metaFiles = fs.readdirSync(voiceDir).filter(f => f.endsWith('.json'));
  for (const mf of metaFiles) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(voiceDir, mf), 'utf-8'));
      const matched = meta.keywords.some(kw => text.includes(kw));
      if (matched) {
        const audioPath = path.join(voiceDir, meta.file);
        if (fs.existsSync(audioPath)) return fs.readFileSync(audioPath);
      }
    } catch (e) {}
  }
  return null;
}

// ========== TTS 情感风格选择 ==========
function selectTTSStyle(text) {
  const t = text || '';
  if (/哈哈|开心|笑|嘿嘿|嘻|好玩|开心|快乐|耶/.test(t)) return { style: 'cheerful', rate: '-15%', pitch: '+15Hz' };
  if (/想你|爱你|喜欢|爱|亲亲|抱抱|想|宝贝|宝宝/.test(t)) return { style: 'affectionate', rate: '-20%', pitch: '+12Hz' };
  if (/难过|伤心|哭|TT|呜呜|心疼|不开心/.test(t)) return { style: 'sad', rate: '-20%', pitch: '+5Hz' };
  if (/晚安|早安|拜拜|再见|早点睡/.test(t)) return { style: 'gentle', rate: '-25%', pitch: '+8Hz' };
  return { style: 'gentle', rate: '-15%', pitch: '+12Hz' };
}

// 清洗文本用于 TTS 合成：去掉表情标记 [xxx]、emoji、特殊符号
function cleanTextForTTS(text) {
  return (text || '')
    .replace(/\[[一-龥a-zA-Z]+\]/g, '')  // [翻白眼] [害羞] 等
    .replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{FE00}-\u{FE0F}]/gu, '')  // emoji
    .replace(/[～~]+/g, '。')  // 波浪
    .replace(/\s+/g, ' ')
    .trim();
}

// 将情绪风格映射为 Qwen3-TTS 中文指令（综合文本+角色心情）
function getEmotionInstruct(text, slug) {
  const t = text || '';
  // 1. 文本关键词检测
  if (/哈哈|开心|笑|嘿嘿|嘻|好玩|快乐|耶/.test(t)) return '用非常开心兴奋的语气说话';
  if (/想你|爱你|喜欢|爱|亲亲|抱抱|想|宝贝|宝宝/.test(t)) return '用温柔撒娇的语气说话';
  if (/难过|伤心|哭|TT|呜呜|心疼|不开心/.test(t)) return '用低沉难过的语气说话';
  if (/生气|烦|滚|讨厌|别烦|走开/.test(t)) return '用生气不耐烦的语气说话';
  // 2. 角色当前心情
  if (slug) {
    try {
      const mood = getDominantMood(slug);
      if (mood === 'happy') return '用开心的语气说话';
      if (mood === 'angry') return '用生气不耐烦的语气说话';
      if (mood === 'sad') return '用低沉难过的语气说话';
    } catch(e) {}
  }
  return null; // 默认不加指令
}

// ========== 情绪引擎 v2 — 10 状态 + 转移概率矩阵 + 亲密度 ==========
const EMOTIONS = ['happy', 'shy', 'sad', 'angry', 'coquettish', 'excited', 'playful', 'tender', 'moved', 'confused', 'calm', 'relaxed', 'worried', 'tired', 'annoyed', 'embarrassed', 'surprised', 'relieved'];
const EMOTION_LABEL = { happy:'开心', shy:'害羞', sad:'难过', angry:'生气', coquettish:'撒娇', excited:'兴奋', playful:'调皮', tender:'温柔', moved:'感动', confused:'困惑', calm:'平静', relaxed:'安心', worried:'担心', tired:'疲惫', annoyed:'不耐烦', embarrassed:'尴尬', surprised:'惊讶', relieved:'松了一口气' };
const EMOTION_EMOJI = { happy:'😊', shy:'🫣', sad:'😢', angry:'💢', coquettish:'🥺', excited:'🤩', playful:'😏', tender:'🌷', moved:'🥹', confused:'😵', calm:'😌', relaxed:'☺️', worried:'😟', tired:'😮‍💨', annoyed:'🙄', embarrassed:'😳', surprised:'😯', relieved:'😌' };

// 转移概率矩阵：当前 -> 下一状态的相对权重
const TRANSITION = {
  calm:      { happy:4, shy:2, coquettish:1, relaxed:3, excited:1 },
  happy:     { happy:4, excited:3, coquettish:2, calm:2, shy:1 },
  shy:       { shy:3, happy:2, calm:2, coquettish:2, worried:1 },
  sad:       { calm:3, coquettish:2, worried:2, shy:1, happy:1 },
  angry:     { calm:3, sad:2, angry:2, confused:1, happy:1 },
  coquettish:{ coquettish:3, happy:3, shy:2, excited:1 },
  excited:   { happy:4, coquettish:2, calm:2, excited:2 },
  confused:  { calm:3, shy:2, confused:2, happy:1 },
  relaxed:   { relaxed:4, calm:3, shy:2, happy:1, coquettish:1 },
  worried:   { calm:3, sad:2, confused:2, coquettish:1 },
};

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

function loadEmotion(slug) {
  try {
    const file = path.join(ECHOES_DIR_ROOT, slug, 'data', 'emotion.json');
    if (fs.existsSync(file)) {
      const d = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (d.current && EMOTIONS.includes(d.current)) return d;
    }
  } catch (e) {}
  return null;
}
function saveEmotion(slug, e) {
  if (emotionEngine) return emotionEngine.save(slug, e);
  try {
    const dir = path.join(ECHOES_DIR_ROOT, slug, 'data');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'emotion.json'), JSON.stringify(e, null, 2), 'utf-8');
  } catch (err) {}
}
function getEmotionState(slug) {
  if (emotionEngine) return emotionEngine.getState(slug);
  if (!emotionState[slug]) {
    emotionState[slug] = loadEmotion(slug) || {
      current: 'calm', intensity: 0.5, warmth: 0.6,
      sentimentBuffer: [], interactionCount: 0, positiveCount: 0,
      turnsInMood: 0, previousMood: null, lastMoodChangeAt: Date.now(), lastUpdate: Date.now(),
    };
  }
  return emotionState[slug];
}
const emotionState = {};

// 简单情感分析
function analyzeSentiment(text) {
  const pos = ['喜欢','爱','开心','好','棒','谢谢','想','美','可爱','哈哈','嘿嘿','嗯嗯','抱抱','亲','暖','甜','宝','乖','❤','😊','🥺','😘','✨','宝宝','亲亲','爱你','想你'];
  const neg = ['烦','累','难过','不开心','讨厌','滚','别','不想','生气','压力','痛苦','焦虑','无聊','随便','算了','骗','撒谎','分手'];
  let pc = 0, nc = 0;
  for (const w of pos) if (text.includes(w)) pc++;
  for (const w of neg) if (text.includes(w)) nc++;
  if (pc + nc === 0) return 0.05;
  return (pc - nc) / (pc + nc + 1);
}

// 直接触发检测
function detectEmotionTrigger(text) {
  const triggers = {
    excited: ['惊喜','礼物','出去玩','过来','见面','真的吗','哇'],
    shy: ['可爱','漂亮','喜欢','想你了','爱你','老婆','宝宝'],
    coquettish: ['抱抱','亲亲','撒娇','想要','陪我','不理','哄'],
    sad: ['分手','离开','不要你','不喜欢','讨厌你','累了'],
    angry: ['骗','撒谎','说实话','为什么','又这样'],
    worried: ['生病','加班','熬夜','不开心','难受','不舒服','胃疼','胃痛','头疼','没吃饭','没好好吃饭','累'],
    confused: ['什么意思','没听懂','听不懂','不明白'],
    happy: ['哈哈','好笑','有趣','开心','好玩'],
  };
  for (const [emotion, words] of Object.entries(triggers)) {
    if (words.some(w => text.includes(w))) return emotion;
  }
  return null;
}

// 采样下一情绪
function sampleNextEmotion(state, timeBias, sentimentMods, directTrigger) {
  if (directTrigger && Math.random() < 0.7) return directTrigger;

  const base = TRANSITION[state.current] || {};
  const weights = {};
  for (const [emotion, weight] of Object.entries(base)) {
    let w = weight + (Math.random() - 0.5) * 0.6;
    w += (timeBias[emotion] || 0) * 3;
    w += (sentimentMods[emotion] || 0) * 3;
    w += (1 - state.warmth) * 0.5 * (emotion === 'shy' || emotion === 'confused' ? 1 : 0);
    weights[emotion] = Math.max(0.05, w);
  }

  const total = Object.values(weights).reduce((a, b) => a + b, 0);
  let r = Math.random() * total, cumulative = 0;
  for (const [emotion, w] of Object.entries(weights)) {
    cumulative += w;
    if (r <= cumulative) return emotion;
  }
  return 'calm';
}

// 更新情绪（对话驱动）
function updateEmotion(slug, userText) {
  if (emotionEngine) return emotionEngine.update(slug, userText);
  const st = getEmotionState(slug);
  const policy = readCharacterMeta(slug).emotion_policy || {};
  const inertia = clamp(Number(policy.inertia ?? 0.62), 0, 0.98);
  const minimumTurns = Math.max(0, Number(policy.minimum_turns_per_mood ?? 1));
  const smoothing = clamp(Number(policy.transition_smoothing ?? 0.3), 0.05, 0.8);
  st.interactionCount = (st.interactionCount || 0) + 1;
  st.turnsInMood = Number(st.turnsInMood || 0);

  const sentiment = analyzeSentiment(userText);
  const buf = st.sentimentBuffer || [];
  buf.push(sentiment);
  if (buf.length > 10) buf.shift();
  st.sentimentBuffer = buf;
  const avgSentiment = buf.reduce((a, b) => a + b, 0) / buf.length;
  if (sentiment > 0.3) st.positiveCount = (st.positiveCount || 0) + 1;

  // 亲密度
  st.warmth = clamp((st.warmth || 0.6) + sentiment * 0.02 + 0.001, 0.1, 1.0);

  // 时间偏差
  const hour = new Date().getHours();
  let timeBias = {};
  if (hour >= 6 && hour < 10) timeBias = { happy: 0.15, excited: 0.05 };
  else if (hour >= 18 && hour < 23) timeBias = { coquettish: 0.1, relaxed: 0.05 };
  else if (hour >= 23 || hour < 6) timeBias = { relaxed: 0.1, shy: 0.05, coquettish: 0.05 };

  // 情感修正
  let sentimentMods = {};
  if (avgSentiment < -0.4) sentimentMods = { sad: 0.2, worried: 0.1, angry: 0.05 };
  else if (avgSentiment > 0.5) sentimentMods = { happy: 0.15, excited: 0.1, coquettish: 0.05 };

  const trigger = detectEmotionTrigger(userText);
  if (trigger) st.lastDirectTrigger = { mood: trigger, at: Date.now() };
  const previousMood = st.current || 'calm';
  const candidateMood = trigger || sampleNextEmotion(st, timeBias, sentimentMods, null);
  if (candidateMood !== previousMood) {
    const protectedByMinimum = st.turnsInMood < minimumTurns;
    const switchChance = trigger
      ? 1
      : (protectedByMinimum ? 0 : 1 - inertia);
    if (Math.random() < switchChance) {
      st.previousMood = previousMood;
      st.current = candidateMood;
      st.turnsInMood = 0;
      st.lastMoodChangeAt = Date.now();
    } else {
      st.current = previousMood;
      st.turnsInMood++;
    }
  } else {
    st.turnsInMood++;
  }

  // 强度
  const targetIntensity = clamp(0.5 + avgSentiment * 0.3 + st.warmth * 0.2 + (trigger ? 0.2 : 0), 0.15, 1);
  st.intensity = clamp(st.intensity + (targetIntensity - st.intensity) * smoothing, 0.1, 1);
  st.lastUpdate = Date.now();
  saveEmotion(slug, st);
  return st;
}

// 环境扰动（天气/周末/时段）
function applyEnvPerturbation(slug) {
  if (emotionEngine) return emotionEngine.applyEnvironment(slug);
  const st = getEmotionState(slug);
  const policy = readCharacterMeta(slug).emotion_policy || {};
  const shiftChance = clamp(Number(policy.environment_shift_chance ?? 0.2), 0, 1);
  const now = new Date(); const hour = now.getHours();
  if (weatherCache) {
    const d = (weatherCache.weatherDesc || '').toLowerCase();
    if (d.includes('晴') || d.includes('sunny')) { if (Math.random() < shiftChance) st.current = 'happy'; }
    if (d.includes('雨') || d.includes('rain')) { if (Math.random() < shiftChance) st.current = 'sad'; }
  }
  if (now.getDay() === 0 || now.getDay() === 6) { if (Math.random() < shiftChance * 0.75) st.current = 'relaxed'; }
  if (hour >= 23 || hour < 5) { if (Math.random() < shiftChance) st.current = 'calm'; }
  st.lastUpdate = Date.now();
  saveEmotion(slug, st);
}

function getDominantMood(slug) {
  if (emotionEngine) return emotionEngine.getDominantMood(slug);
  return getEmotionState(slug).current || 'calm';
}
// 兼容旧 4 状态 API
function getEmotion(slug) {
  if (emotionEngine) return emotionEngine.getLegacy(slug);
  const st = getEmotionState(slug);
  return { current: st.current, intensity: st.intensity, warmth: st.warmth, happy: 50, angry: 5, sad: 10, calm: 20, lastUpdate: st.lastUpdate };
}

// 随机扰动（每30分钟触发的微调）
function applyRandomPerturbation(slug) {
  if (emotionEngine) return emotionEngine.applyRandom(slug);
  const st = getEmotionState(slug);
  if (Date.now() - st.lastUpdate < 25 * 60 * 1000) return;
  const policy = readCharacterMeta(slug).emotion_policy || {};
  const driftChance = clamp(Number(policy.random_drift_chance ?? 0.1), 0, 1);
  if (Math.random() < driftChance) {
    const adjacent = Object.keys(TRANSITION[st.current] || { calm: 1 });
    const next = adjacent[Math.floor(Math.random() * adjacent.length)] || st.current;
    if (next !== st.current) {
      st.previousMood = st.current;
      st.current = next;
      st.turnsInMood = 0;
      st.lastMoodChangeAt = Date.now();
    }
  }
  st.lastUpdate = Date.now();
  saveEmotion(slug, st);
}

// ========== 唤醒状态 ==========
const wakeState = {}; // slug -> { woken: bool, wokenAt: timestamp, replyCount: number }
function tryWakeUp(slug, userText) {
  const wakeWords = /唤醒|醒醒|醒了吗|醒一醒|快醒醒|起来了|起床了|在吗/;
  const schedule = getScheduleStatus(slug);
  if ((schedule.status === 'sleeping' || schedule.status === 'nap') && wakeWords.test(userText || '')) {
    wakeState[slug] = { woken: true, wokenAt: Date.now(), replyCount: 0 };
    console.log(`[唤醒][${slug}] 🔔 被吵醒了！`);
    return true;
  }
  // 已经在唤醒状态，增加计数
  if (wakeState[slug] && wakeState[slug].woken) {
    wakeState[slug].replyCount++;
    // 30 分钟没说话就睡着
    if (Date.now() - wakeState[slug].wokenAt > 30 * 60 * 1000) {
      wakeState[slug].woken = false;
    }
    // 用户说晚安就睡着
    if (/晚安|快睡|早点睡|睡了|拜拜/.test(userText || '')) {
      wakeState[slug].woken = false;
    }
  }
  return false;
}
function isWoken(slug) {
  const w = wakeState[slug];
  if (!w || !w.woken) return false;
  if (Date.now() - w.wokenAt > 30 * 60 * 1000) { w.woken = false; return false; }
  return true;
}

// ========== 作息系统 ==========
function getScheduleStatus(slug) {
  if (isWoken(slug)) return { status: 'woken', text: '被吵醒了 🥱', replySpeed: 0.7 };

  const now = new Date();
  const hour = now.getHours();
  const day = now.getDay();
  const isWeekend = day === 0 || day === 6;
  const minute = now.getMinutes();

  // 睡觉：1:00-6:00
  if (hour >= 1 && hour < 6) return { status: 'sleeping', text: '睡觉中 😴', replySpeed: 0.05 };
  // 刚醒：6:00-7:00
  if (hour >= 6 && hour < 7) return { status: 'waking', text: '刚醒 🥱', replySpeed: 0.5 };
  // 午睡：13:00-14:00
  if (hour >= 13 && hour < 14 && Math.random() < 0.4) return { status: 'nap', text: '午睡中 😴', replySpeed: 0.1 };
  // 上课：工作日 8:00-17:00
  if (!isWeekend && hour >= 8 && hour < 17) return { status: 'class', text: '上课中 📚', replySpeed: 0.6 };
  // 正常
  return { status: 'online', text: '在线 💚', replySpeed: 1.0 };
}

// ========== 弛豫时间 ==========
function calcRelaxationTime(slug, userText) {
  const schedule = getScheduleStatus(slug);
  const mood = getDominantMood(slug);
  const urgentWords = /在吗|急|马上|快|立刻|赶紧|救命|怎么办/;

  // 默认峰值 30s，sigma 小一点避免尾巴太长
  let mu = Math.log(30);
  let sigma = 0.5;

  // 心情调节
  if (mood === 'angry') mu = Math.log(8);     // 生气秒回
  if (mood === 'happy') mu = Math.log(15);    // 开心快回
  if (mood === 'sad') mu = Math.log(120);     // 难过慢回

  // 情境调节
  if (schedule.status === 'woken') {
    const w = wakeState[slug];
    mu = (w && w.replyCount <= 1) ? Math.log(8) : Math.log(25); // 刚被吵醒秒回，后续正常
  }
  if (schedule.status === 'sleeping') { mu = Math.log(7200); sigma = 2.0; }
  if (schedule.status === 'nap') { mu = Math.log(2400); sigma = 1.5; }
  if (schedule.status === 'class') mu = Math.log(180);
  if (schedule.status === 'waking') mu = Math.log(60);

  // 紧急词 → 秒回
  if (urgentWords.test(userText || '')) mu = Math.log(8);

  // 生成对数正态分布随机值
  const z = Math.sqrt(-2 * Math.log(Math.random())) * Math.cos(2 * Math.PI * Math.random());
  let delay = Math.exp(mu + sigma * z);
  delay = clamp(delay, 5, 14400); // 5s ~ 4h
  const ms = Math.round(delay * 1000);

  console.log(`[弛豫][${slug}] mood=${mood} schedule=${schedule.status} delay=${(ms/1000).toFixed(0)}s`);
  return ms;
}

// ========== 位置感知 ==========
function getLocation(slug) {
  try {
    const locFile = path.join(ECHOES_DIR_ROOT, slug, 'data', 'location.json');
    if (fs.existsSync(locFile)) return JSON.parse(fs.readFileSync(locFile, 'utf-8'));
  } catch (e) {}
  if (readCharacterMeta(slug).strict_grounding === true) {
    return { city: '', updated: null };
  }
  return { city: '内江', updated: null };
}
function saveLocation(slug, city) {
  const dir = path.join(ECHOES_DIR_ROOT, slug, 'data');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'location.json'), JSON.stringify({ city, updated: new Date().toISOString() }, null, 2), 'utf-8');
}

// ========== 身体状态 ==========
const PHYSICAL_STATES = [
  { id: 'normal', text: '', weight: 55 },
  { id: 'waking', text: '刚睡醒，还有点迷糊🥱', weight: 8 },
  { id: 'cooking', text: '在做饭，手上都是油🍳', weight: 6 },
  { id: 'commuting', text: '在地铁上，信号可能不好🚇', weight: 7 },
  { id: 'lowbattery', text: '手机快没电了🔋', weight: 4 },
  { id: 'period', text: '来姨妈了肚子疼🤕', weight: 6 },
  { id: 'watching', text: '在追剧，边看边回📺', weight: 7 },
  { id: 'working', text: '在备课/改作业，回复会慢📝', weight: 7 },
];
const physicalStates = {}; // slug -> { state, updated }
function getPhysicalState(slug) {
  const s = physicalStates[slug];
  if (!s || Date.now() - s.updated > 60 * 60 * 1000) {
    const totalW = PHYSICAL_STATES.reduce((sum, ps) => sum + ps.weight, 0);
    let r = Math.random() * totalW;
    let chosen = PHYSICAL_STATES[0];
    for (const ps of PHYSICAL_STATES) { r -= ps.weight; if (r <= 0) { chosen = ps; break; } }
    physicalStates[slug] = { state: chosen, updated: Date.now() };
  }
  return physicalStates[slug].state;
}

// ========== 注意力状态 ==========
const attentionStates = {}; // slug -> { distracted: bool, updated }
function getAttentionState(slug) {
  const s = attentionStates[slug];
  if (!s || Date.now() - s.updated > 20 * 60 * 1000) {
    attentionStates[slug] = { distracted: Math.random() < 0.3, updated: Date.now() };
  }
  return attentionStates[slug];
}

// ========== 主动消息刹车 ==========
const proactiveCounters = {}; // slug -> { unanswered, lastSent }
function loadProactiveCounter(slug) {
  if (proactiveCounters[slug]) return proactiveCounters[slug];
  const file = path.join(ECHOES_DIR_ROOT, slug, 'data', 'proactive_state.json');
  proactiveCounters[slug] = readJsonFileSafe(file, { unanswered: 0, lastSent: 0, lastAttemptAt: 0 }) || { unanswered: 0, lastSent: 0, lastAttemptAt: 0 };
  return proactiveCounters[slug];
}
function saveProactiveCounter(slug) {
  const dir = path.join(ECHOES_DIR_ROOT, slug, 'data');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeJsonFileSafe(path.join(dir, 'proactive_state.json'), loadProactiveCounter(slug));
}
function canSendProactive(slug) {
  const c = loadProactiveCounter(slug);
  const policy = readCharacterMeta(slug).event_policy || {};
  const maxUnanswered = Number(policy.maximum_unanswered_proactive ?? 2);
  const minimumIntervalMs = Number(policy.proactive_minimum_interval_hours || 0) * 60 * 60 * 1000;
  const now = Date.now();
  if (c.unanswered >= maxUnanswered) return false;
  if (minimumIntervalMs > 0 && c.lastSent && now - c.lastSent < minimumIntervalMs) return false;
  // 上一条没回 → 至少等4小时
  if (c.unanswered >= 1 && now - c.lastSent < 4 * 60 * 60 * 1000) return false;
  // 深夜不主动发
  const hour = new Date().getHours();
  if (hour >= 22 || hour < 8) return false;
  return true;
}
function onProactiveSent(slug) {
  const counter = loadProactiveCounter(slug);
  counter.unanswered++;
  counter.lastSent = Date.now();
  saveProactiveCounter(slug);
}
function onUserReplied(slug) {
  const counter = loadProactiveCounter(slug);
  counter.unanswered = 0;
  saveProactiveCounter(slug);
}

// ========== 微观事件扰动系统 ==========
const MICRO_EVENTS = {
  weather_sunny: [
    '刚出门就被太阳晒得睁不开眼，感觉今天要黑一个度[流泪]',
    '防晒霜涂了三层，出门十分钟就感觉在融化[可怜]',
    '等公交的时候太阳直射脑门，感觉自己在烤红薯[抓狂]',
    '教室空调坏了，我一边讲课一边冒汗，学生都在偷笑[尴尬]',
    '想喝冰奶茶，但外卖小哥说太晒了要等四十分钟[委屈]',
    '走在路上影子都快晒没了，热得想直接躺地上[发呆]',
    '穿凉鞋出门，脚背晒出了凉鞋印子，好丑[流泪]',
    '杭州这太阳，早上八点就像中午十二点一样毒[生气]',
    '刚洗完头出门，到地铁站头发就干了，省了吹风机[酷]',
    '热得连火锅都不想吃了，只想抱着空调过日子[可怜]',
    '太阳太大，拍的照片全是过曝的，脸都看不清[抓狂]',
    '地铁站到公司那两百米，走得我汗流浃背[流泪]',
    '晒得我刘海变成三根面条贴在额头上[尴尬]',
    '今天没带伞，一路用手挡太阳，像在演谍战片[发呆]',
    '骑车上班，手背晒得跟红烧猪蹄一样红[可怜]',
    '热到手机发烫自动关机，差点导航不了[抓狂]',
    '在阳台晒了件白T，十分钟就干了还有阳光的味道[开心]',
    '太阳晃得我在地铁上看手机都要调最亮[委屈]',
    '杭州这高温，我连下楼拿快递都不想动[发呆]',
    '防晒喷雾喷了一瓶，感觉自己在浇花[酷]',
    '中午出去买饭，回来发现手臂分层了[流泪]',
    '教室窗户太大，阳光直射黑板，学生说看不清[抓狂]',
    '热到只想吃冰西瓜配空调，其他都拒绝[可怜]',
    '今天穿吊带出门，肩膀晒得红红的像煮熟的虾[尴尬]',
    '等红绿灯的时候，感觉自己像站在烤炉上[生气]',
    '太阳晒得我眼妆都快化了，变成熊猫眼[流泪]',
    '杭州这天气，出门五分钟流汗两小时[抓狂]',
    '想约宝宝晚上散步，他说太热了要在家吹空调[委屈]',
    '晒到皮肤发烫，摸一下自己的手臂都嫌烫手[发呆]',
    '今天穿深色衣服，吸热吸得我后背全是汗[可怜]',
    '太阳大得我连奶茶店都不想走出去买[尴尬]',
    '出门忘涂防晒霜，现在脸在发烫像发烧[抓狂]',
    '热得我在地铁上都想把空调出风口对着脸吹[酷]',
    '杭州太阳晒得我连妆都不想化了，反正会花[流泪]',
    '今天没带墨镜，一路眯着眼睛走路像没睡醒[发呆]',
    '晒得我皮肤黏糊糊的，感觉像涂了一层胶水[委屈]',
    '空调房里待久了，出门被热气呛到咳嗽[可怜]',
    '热到只想瘫在沙发上，连动手指都嫌累[生气]',
    '今天穿短裤出门，大腿晒出了网格纹[尴尬]',
    '太阳晒得我连逛街的心情都没有，只想回家[流泪]',
    '杭州这太阳，我感觉自己快成晒干的红辣椒了[抓狂]',
    '等地铁的时候躲在柱子后面，像在躲子弹[酷]',
    '热到把冰贴贴满额头，同事笑我是爱因斯坦[发呆]',
    '今天涂了防晒霜，但出汗太多感觉全白涂了[委屈]',
    '太阳晒得我连火锅底料都不想买，怕融化了[可怜]',
    '出门前喷了定妆喷雾，结果出汗全没了[尴尬]',
    '杭州高温，我连遛狗都取消了，怕狗中暑[流泪]',
    '热得我在地铁上站着都能睡着，太消耗体力了[发呆]',
    '今天晒得皮肤发红，晚上得敷三层面膜急救[抓狂]',
    '太阳大得我都不敢看窗外，感觉眼睛要瞎[可怜]',
    '晒到脚背发烫，回家发现脚趾都晒出印子了[委屈]',
    '杭州这太阳，让我一个四川人都想回老家避暑[酷]',
    '热得只想喝冰水，但喝多了又怕肚子疼[尴尬]',
    '今天出门像在蒸桑拿，免费的高温瑜伽[流泪]',
  ],
  weather_rain: [
    '靠！杭州这雨下得跟天漏了一样，我鞋子全湿透了[流泪]',
    '又忘带伞了，在地铁口等雨小，饿得肚子咕咕叫[委屈]',
    '刚出门风超大，伞直接被吹翻了，我像个傻子一样追伞[尴尬]',
    '今天骑车上班，路上积水溅了我一裤腿泥巴，好烦[生气]',
    '梅雨季衣服晾三天都不干，我都没内裤穿了[抓狂]',
    '点个外卖超时一小时，骑手说雨太大路都淹了[可怜]',
    '刚才冲进地铁站躲雨，刘海塌成条形码了[发呆]',
    '宝宝说给我送了伞，结果他自己淋湿了，有点心疼[委屈]',
    '杭州这雨下得我膝盖疼，老寒腿都要犯了[流泪]',
    '出门发现鞋里有水，原来是昨晚窗户没关飘进来了[尴尬]',
    '在地铁上看到好多人拎着湿漉漉的伞，同病相怜[发呆]',
    '刚买的新裙子被雨淋透了，缩水了怎么办[大哭]',
    '今天不想出门了，点个辣火锅外卖，雨再大也要吃[酷]',
    '等公交的时候一辆车过去溅我一身水，气得想骂人[生气]',
    '宝宝说周末带我去吃鱼，结果台风来了出不了门[可怜]',
    '衣服晾在阳台被风吹跑了，楼下找半天没找到[抓狂]',
    '今天穿了白裙子出门，结果被雨水染成花裙子了[尴尬]',
    '地铁站门口全是人在躲雨，挤得跟罐头一样[发呆]',
    '刚才踩到松动的砖头，溅了一腿泥水，好崩溃[流泪]',
    '梅雨季太潮了，我墙上都长霉斑了，难受[委屈]',
    '想喝杯热奶茶暖暖身子，结果外卖小哥说路不好走[可怜]',
    '今天没化妆出门，结果下雨淋得跟鬼一样[尴尬]',
    '风太大了，我的伞直接报废了，又得买新的[生气]',
    '杭州这雨怎么比四川还绵，下起来没完没了[抓狂]',
    '鞋子湿了去便利店买拖鞋，结果拖鞋也打滑[发呆]',
    '刚才打滴滴，等了半小时都没人接单[流泪]',
    '淋雨回家发现冰箱里只有半盒蛋挞，更想哭了[委屈]',
    '宝宝说晚上来接我，结果他自己也被堵在路上了[可怜]',
    '今天穿了拖鞋出门，结果脚趾头泡白了[尴尬]',
    '台风天叫了个外卖，等了三小时终于到了[酷]',
    '衣服晾在室内不通风，一股馊味，好上头[抓狂]',
    '下班雨太大，跟同事挤一把伞，肩膀全湿了[委屈]',
    '路过积水坑没看清，一脚踩进去，手机差点掉了[尴尬]',
    '梅雨季家里湿哒哒的，开空调除湿都没用[发呆]',
    '今天想穿美美的裙子去约会，结果下雨泡汤了[可怜]',
    '刚做的头发被雨淋成直的了，气死我了[生气]',
    '宝宝说给我买了暖手宝，结果快递泡水了[流泪]',
    '杭州这雨下得我心情都抑郁了，想回四川吃火锅[抓狂]',
    '等雨小的时候看到一对情侣撑伞，酸了[委屈]',
    '今天穿的运动鞋湿透了，走路嘎吱嘎吱响[尴尬]',
    '台风天窗户漏风，吹得我头都疼了[发呆]',
    '叫了两次外卖都被取消了，今晚只能吃泡面[可怜]',
    '淋雨回来赶紧冲个热水澡，结果热水器坏了[抓狂]',
    '今天在地铁站看到一个小姐姐摔了一跤，好惨[发呆]',
    '梅雨天连猫都想离家出走了，天天躲在被窝里[委屈]',
    '宝宝说雨太大让我别出门了，他自己来我家做饭[酷]',
    '刚才伞被风吹走，追了两条街才捡回来[尴尬]',
    '今天雨小了点，赶紧出门囤点零食和泡面[开心]',
    '鞋子晾了两天还是湿的，只能穿凉鞋上班[发呆]',
    '杭州这雨下得我连逛街的心情都没了[生气]',
    '刚刚路过奶茶店，看到排了好长的队[委屈]',
    '宝宝发消息说他也淋湿了，让我赶紧喝热水[可怜]',
    '今天终于出太阳了，结果又下太阳雨，耍我呢[抓狂]',
    '淋雨回家发现钥匙忘带了，蹲楼道等开锁师傅[流泪]',
    '梅雨季终于要过去了，赶紧晒被子庆祝一下[开心]',
  ],
  weather_cold: [
    '早上出门冷得我直接缩成鹌鹑，想请假回家躺着[流泪]',
    '今天风大得我头发像被榨汁机打过一样乱飞[抓狂]',
    '杭州这种湿冷真的是魔法攻击，穿羽绒服都挡不住[可怜]',
    '空调开了半小时还吹冷风，我怀疑它在跟我作对[生气]',
    '被窝太暖和了，闹钟响了三次我都没爬起来[发呆]',
    '早上打伞出门，风吹得伞都快翻过去了[尴尬]',
    '手冻得打字都费劲，回消息全靠语音转文字[流泪]',
    '今天穿得像粽子一样出门，感觉自己圆滚滚的[委屈]',
    '骑着共享单车上班风吹得我眼泪直飙，太惨了[可怜]',
    '教室窗户漏风，上课的时候我直搓手取暖[尴尬]',
    '下班回家路上买了杯热奶茶，抱着暖手才活过来[酷]',
    '今天地铁站台等车冷得我原地蹦跳像只兔子[发呆]',
    '洗完澡出来发现房间比外面还冷，崩溃了[抓狂]',
    '昨晚冷得睡不着，爬起来又加了一床毛毯[可怜]',
    '办公室暖气一点都不给力，我只能抱着暖水袋上课[生气]',
    '今天穿了两条秋裤，走路都像企鹅一样摇摇摆摆[尴尬]',
    '杭州的风真的是往骨头缝里钻，我服了[流泪]',
    '早上想化个美美的妆，结果手抖得眼线画歪了[抓狂]',
    '出门忘了戴围巾，冷风灌进脖子里差点原地去世[可怜]',
    '今天降温降得我连火锅都不想吃，只想裹被子里[发呆]',
    '回家第一件事就是开电热毯，再也不想离开床[开心]',
    '冷得我连手机都不想玩，手指头僵得按不动屏幕[委屈]',
    '今天风太大了，走路感觉自己在跟空气打架[尴尬]',
    '早上洗脸用冷水，冰得我嗷嗷叫了一声[抓狂]',
    '杭州的冬天让我这个四川人想回老家烤火了[流泪]',
    '穿厚袜子也挡不住脚冷，脚底板像踩在冰块上[可怜]',
    '今天出门前犹豫要不要带暖宝宝，结果最后还是忘了[发呆]',
    '下班路上看到烤红薯摊，果断买了一个暖手又暖胃[开心]',
    '上课的时候学生问我为什么声音发抖，我说是被冻的[尴尬]',
    '今天风刮得我刘海都飞起来了，照镜子笑死自己[酷]',
    '晚上回家泡了个热水脚，感觉终于活过来了[开心]',
    '杭州湿冷真的太霸道了，穿再厚都没用[生气]',
    '今天想点杯热奶茶，结果外卖小哥说风太大送得慢[抓狂]',
    '早上出门感觉自己像只笨重的熊，走路都费劲[委屈]',
    '空调开了一整天，房间还是冷得像冰窖一样[发呆]',
    '今天冷得我想请假在家躺着，但想到工资还是算了[流泪]',
    '风大得我撑伞根本撑不住，最后索性淋着雨跑[尴尬]',
    '手冻得连钥匙都拿不稳，在门口掏了半天才开门[可怜]',
    '今天穿高领毛衣还觉得冷，脖子上又加了一条围巾[委屈]',
    '下班回家路上买了热乎乎的蛋挞，幸福感拉满[开心]',
    '杭州的冬天让我学会了怎么像仓鼠一样缩成一团[酷]',
    '今天风刮得我眼睛都睁不开，走路全靠感觉[发呆]',
    '冷得我想把被窝背在身上去上班，太离谱了[抓狂]',
    '早上想喝热豆浆，结果摊主说今天风大不出摊了[流泪]',
    '教室里的暖风机吹得我脸发烫但脚还是冰的[尴尬]',
    '今天穿了件超厚羽绒服，同事笑我像颗球[委屈]',
    '晚上风刮得窗外呜呜响，我一个人窝被子里有点怕[可怜]',
    '杭州这种湿冷让我连周末出门逛街的欲望都没了[发呆]',
    '今天冷得我连最爱的辣火锅都不想吃了，想喝热汤[委屈]',
    '睡前灌了个热水袋捂脚，感觉自己是世界上最幸福的人[开心]',
  ],
  food: [
    '刚刚外卖踩雷了，点了麻辣香锅结果全是肥肉[流泪]',
    '自己煮螺蛳粉，结果粉煮得太软像糊糊了[尴尬]',
    '同事带了她妈妈做的辣子鸡，好好吃，我疯狂炫[色]',
    '今天蛋挞瘾犯了，下班买了两只葡挞，酥皮掉了一身[开心]',
    '点了一份酸菜鱼，鱼刺好多啊，我边吃边挑[委屈]',
    '食堂土豆丝炒得太淡了，我偷偷加了一勺老干妈[酷]',
    '外卖迟到半小时，我饿得把桌上的辣条先干完了[生气]',
    '宝宝说周末带我去吃火锅，我开心得在办公室转圈[开心]',
    '杨枝甘露好好喝，西柚粒超多，甜度刚刚好[色]',
    '路边摊买了烤苕皮，辣得我狂吸鼻子还要吃[抓狂]',
    '自己做饭翻车了，煎鱼直接粘锅变鱼碎[流泪]',
    '点了一份冒菜，全是豆芽没几片肉，好气哦[生气]',
    '同事带了一盒蛋挞分我，我当场认她做姐妹[开心]',
    '吃土豆丝盖饭，土豆丝脆脆的又辣，太满足了[色]',
    '奶茶点了豆乳玉麒麟，结果忘了选糖度，甜齁了[尴尬]',
    '火锅瘾来了，翻出冰箱里的火锅底料煮了泡面[可怜]',
    '外卖小哥打电话说找不到楼，我下楼等了三分钟[发呆]',
    '在超市买了包辣条，边走边吃被风吹了一脸[尴尬]',
    '鱼香肉丝里没有鱼，但土豆丝炒得真不错[酷]',
    '晚上饿得睡不着，点了份炸鸡外卖，罪恶但快乐[色]',
    '蛋挞买一送一，我当场买了四个，计划当早餐[开心]',
    '路边摊的铁板土豆好好吃，我让老板多加辣椒[色]',
    '自己煮了番茄鱼，鱼片煮老了，但我硬吃完了[委屈]',
    '宝宝给我点了奶茶外卖，豆乳玉麒麟加芋泥[害羞]',
    '外卖麻辣烫里的土豆片煮得刚刚好，太幸福了[开心]',
    '同事带了自己做的泡椒凤爪，辣得我眼泪直流[流泪]',
    '中午食堂有糖醋鱼，刺太多我只吃了几口[可怜]',
    '蛋挞瘾犯了，跑了两家店才买到刚出炉的[酷]',
    '点了份水煮鱼，辣得我鼻涕眼泪一起流，爽[色]',
    '外卖到了发现没给筷子，我用勺子吃完了米饭[尴尬]',
    '路边摊的烤鱼太好吃了，我连骨头都嗦干净了[开心]',
    '自己煮了酸辣土豆粉，酸辣味超正，我干了三碗[色]',
    '奶茶点了杨枝甘露，结果西柚粒酸得我皱眉[委屈]',
    '火锅底料炒饭，炒得有点糊了但辣味很香[酷]',
    '同事分了我一块巧克力，我吃完更想吃辣的了[发呆]',
    '外卖小哥把汤洒了，我打开袋子看到一片红油[生气]',
    '蛋挞放凉了不好吃，我用微波炉叮了十秒[尴尬]',
    '路边摊的狼牙土豆，老板多给我加了折耳根[开心]',
    '吃了顿麻辣鱼，刺太多我差点卡喉咙[流泪]',
    '宝宝说这周末带我去吃重庆火锅，我准备好了[色]',
    '自己做了蛋炒饭，鸡蛋炒老了但加了老干妈无敌[酷]',
    '奶茶豆乳玉麒麟喝到最后都是豆乳，好满足[开心]',
    '外卖点了香辣土豆片，结果送来是凉拌的[发呆]',
    '同事带了自家做的辣酱，我直接拌饭吃了两碗[色]',
    '火锅瘾犯了，点了外卖冒菜假装自己在吃火锅[可怜]',
    '蛋挞买回来被挤碎了，我用勺子挖着吃完了[委屈]',
    '吃鱼时被鱼刺卡了，喝了一大口醋才咽下去[流泪]',
    '路边摊的麻辣串串，我吃了二十串还不想走[色]',
    '自己煮了泡面加蛋加土豆，泡面煮得太烂了[尴尬]',
    '同事带了一盒蛋挞，我抢了两个，真香[开心]',
    '奶茶点了杨枝甘露，结果少放了西米，差评[生气]',
    '外卖迟到了半小时，我饿得啃了块干面包[可怜]',
    '食堂的酸辣土豆丝，我让阿姨多打了半勺[酷]',
    '路边摊的烤鱼辣得我嘴唇发麻，但停不下来[色]',
    '自己做了火锅底料炒土豆片，香得我舔盘子[开心]',
    '宝宝给我点了奶茶，豆乳玉麒麟加珍珠[害羞]',
    '外卖麻辣香锅里的土豆片脆脆的，我爱了[色]',
    '蛋挞瘾犯了，买了六个，一口气吃了四个[尴尬]',
    '吃水煮鱼被辣到打嗝，喝了两口奶茶压一压[委屈]',
    '路边摊的煎土豆，外焦里嫩蘸辣椒面绝了[酷]',
    '同事带了自家腌的泡萝卜，酸辣脆爽我狂夹[开心]',
    '外卖点了一份酸菜鱼，鱼片太少都是酸菜[生气]',
    '自己煮了火锅粉，辣得我满头大汗但好爽[色]',
    '奶茶喝到最后吸不上豆乳，打开盖子喝完了[发呆]',
    '火锅底料煮土豆粉，粉煮太软了但辣味够了[尴尬]',
    '蛋挞配奶茶，我就是世界上最幸福的小女孩[开心]',
    '路边摊的烤苕皮加辣，我吃了两份还想吃[色]',
    '今天食堂有红烧鱼，刺多但味道不错吃了半条[委屈]',
    '外卖小哥打电话说迷路了，我等了十分钟[可怜]',
    '自己做了麻辣土豆丝，炒得有点焦但辣味足[酷]',
  ],
  body: [
    '刚被蚊子咬了，小腿上三个包，痒得我抓了半天[抓狂]',
    '姨妈又推迟了，肚子隐隐作痛但啥也没来，我好烦[流泪]',
    '早上起来打了好几个喷嚏，感觉鼻子痒痒的，不会要感冒吧[发呆]',
    '最近掉头发掉得好厉害，洗完澡地漏全是头发，我慌了[可怜]',
    '脚后跟被新鞋磨破了，走路一瘸一拐的，惨兮兮[委屈]',
    '昨晚失眠到三点，翻来覆去就是睡不着，现在眼睛酸死了[流泪]',
    '嗓子有点疼，吞口水都难受，估计是昨天奶茶喝冰的[可怜]',
    '手冷脚冷到不行，在被窝里捂了好久还是冰的[尴尬]',
    '刚才又腰酸了，坐在椅子上怎么都不舒服，感觉像老阿姨[发呆]',
    '做噩梦了，梦见被追着跑，吓醒了心跳砰砰的[流泪]',
    '白天一直打喷嚏，连续打了五六个，同事都看我[尴尬]',
    '胃不舒服，可能是中午辣条吃多了，现在胀胀的[可怜]',
    '黑眼圈重到遮瑕都盖不住，今天上课学生都问我是不是没睡好[尴尬]',
    '腿被蚊子咬了三个包，涂了花露水还是痒[抓狂]',
    '姨妈一直不来，肚子却胀胀的，好烦啊[流泪]',
    '昨晚熬夜改作业，今天头疼了一整天，太阳穴突突的[可怜]',
    '刚才站起来太猛，眼前一黑差点摔倒[发呆]',
    '手又凉了，打字都僵僵的，宝宝说我是冰棍[酷]',
    '吃火锅太辣了，现在胃里火辣辣的，好后悔[流泪]',
    '洗完脸发现脸上又起了小红点，过敏了这是[抓狂]',
    '早上起来嗓子哑了，上课说话都费劲，学生笑我声音像鸭子[尴尬]',
    '腰酸得直不起来，趴在桌上缓了好久[可怜]',
    '昨晚又失眠了，数羊数到两百只还是清醒的[流泪]',
    '脚趾被磨出泡了，走路一瘸一拐的，好疼[委屈]',
    '打喷嚏打到停不下来，鼻涕眼泪一起流[可怜]',
    '姨妈推迟一周了，肚子偶尔疼一下又不来，急死我[抓狂]',
    '头发掉得我怀疑人生，梳一下掉一把，要秃了[流泪]',
    '胃又开始不舒服了，隐隐作痛，可能是昨天冰奶茶喝多了[可怜]',
    '手冷到插进口袋都不想拿出来，打字全靠意志力[发呆]',
    '昨晚做噩梦被吓醒，再也不敢睡了，开灯到天亮[流泪]',
    '嗓子疼到说话都费劲，下午还有课，崩溃[可怜]',
    '又被蚊子咬了，这次在胳膊上，红红的一大片[抓狂]',
    '姨妈不来肚子却一直胀，穿牛仔裤都勒得难受[尴尬]',
    '腰酸到坐不住，只能站着改作业，像个罚站的小朋友[可怜]',
    '早上起来眼睛肿了，像是哭了一夜，其实只是没睡好[流泪]',
    '打喷嚏打到肚子都疼了，鼻子也红红的[可怜]',
    '掉头发掉到浴室地漏堵了，我捞出来一团，心碎[流泪]',
    '胃里翻江倒海，中午吃的东西感觉要吐出来[可怜]',
    '手冷脚冷到睡觉都捂不热，宝宝说我是冰窖[酷]',
    '昨晚熬夜看剧，今天头疼得炸裂，后悔死了[抓狂]',
    '又过敏了，脸上起了小红疹，痒痒的还不能挠[可怜]',
    '嗓子疼到吃不下饭，只能喝粥，我好惨[流泪]',
    '姨妈终于来了？结果只是肚子疼了一场又没了[抓狂]',
    '腰酸到躺床上都难受，翻个身都费劲[可怜]',
    '黑眼圈重得像熊猫，化妆都拯救不了[尴尬]',
    '做噩梦梦见考试迟到，吓醒发现才凌晨三点[流泪]',
    '打喷嚏打到脑袋嗡嗡的，鼻子都擦红了[可怜]',
    '手又冰了，抱热水袋都不管用，天生冷血[发呆]',
    '脚被蚊子咬了，痒得我在办公室偷偷挠，还被学生看到了[尴尬]',
    '胃疼到蜷在沙发上，动都不想动[可怜]',
    '失眠到两点，刷手机越刷越精神，崩溃[流泪]',
    '嗓子疼到咳嗽都疼，感觉要发炎了[可怜]',
    '掉头发掉到我怀疑是不是洗发水有问题[发呆]',
    '姨妈推迟快十天了，要不要去医院看看啊[流泪]',
    '腰酸到站着都疼，只能躺着玩手机[可怜]',
    '早上起来手肿了，戒指都摘不下来[发呆]',
    '又打喷嚏了，一连打了七个，旁边人都惊呆了[尴尬]',
    '手冷到摸手机都感觉冰，指纹都解不开[酷]',
    '噩梦又来了，梦见掉悬崖，吓出一身冷汗[流泪]',
    '胃里咕噜咕噜叫，同事问我是不是饿了，其实是胃不舒服[尴尬]',
  ],
  home: [
    '隔壁又在吵架，好大声哦，隔音太差了想报警又算了[抓狂]',
    '停电了！一个人在家好害怕，蜡烛也不知道放哪了[流泪]',
    '水管漏水了，拿盆接着，等房东来修要好久[委屈]',
    '灯泡又坏了，踩着凳子还是够不到，好气[生气]',
    '快递到驿站了但不想下楼拿，明天再说吧[发呆]',
    '扫地机器人卡在床底下了，趴地上掏半天[尴尬]',
    '洗衣机洗完忘了晾，衣服都捂出味道了[流泪]',
    '热水器忽冷忽热的，洗澡跟渡劫一样[抓狂]',
    '钥匙找不到了，翻遍包包都没有，急死我[流泪]',
    '晾衣服在阳台，风太大吹掉一件，楼下找半天[委屈]',
    '冰箱里的蛋挞被我自己吃完了，好罪恶[尴尬]',
    '炒菜油溅到身上了，新买的睡衣心疼死了[委屈]',
    '马桶堵了，不敢叫师傅，自己拿皮搋子捅[抓狂]',
    '早上闹钟没响，差点迟到，地铁狂奔[流泪]',
    '外卖到了，开门发现是隔壁的，白激动[尴尬]',
    '想煮火锅发现没有火锅底料了，好崩溃[抓狂]',
    '空调遥控器没电了，翻抽屉找电池找半天[发呆]',
    '阳台花忘记浇水，蔫了两盆，好难过[委屈]',
    '蚊子咬了我三个包，半夜起来找电蚊拍[生气]',
    '手机充电线坏了，只有一根，还得撑两天[流泪]',
    '想喝甜奶茶，但懒得点外卖，算了[委屈]',
    '洗完头发现吹风机坏了，湿着头发等干[发呆]',
    '地板拖了两遍还有头发，好烦哦[抓狂]',
    '冰箱里剩菜不想热，直接吃冷的算了[尴尬]',
    '钥匙忘带了，蹲门口等开锁师傅，好惨[流泪]',
    '邻居半夜放音乐，敲墙也没用，真无语[生气]',
    '煮面把锅烧干了，糊味好大，赶紧开窗[尴尬]',
    '瑜伽垫找不到了，原来卷在衣柜角落里[发呆]',
    '想泡脚发现桶里还有昨天的水，恶心到了[流泪]',
    '阳台晾了被子，突然下雨，跑回去收[抓狂]',
    '热水器显示E1，百度半天还是不会修[委屈]',
    '快递箱子堆门口，绊了自己一跤，好痛[流泪]',
    '想煮土豆发现发芽了，扔了又可惜[尴尬]',
    '一个人边吃火锅边看剧，好快乐[开心]',
    '洗完衣服发现洗衣机里掉了一只袜子[发呆]',
    '隔壁装修电钻声好大，耳朵都要聋了[抓狂]',
    '睡前刷到美食视频，饿得睡不着[委屈]',
    '卫生纸用完了，蹲马桶上喊外卖送[尴尬]',
    '灯泡终于换了，照得房间好亮，开心[开心]',
    '晚上听到奇怪响声，结果是冰箱在制冰[发呆]',
    '想开窗通风，发现纱窗有个洞，蚊子进来了[抓狂]',
    '煮了螺蛳粉，整个房间都是味，赶紧开净化器[尴尬]',
    '沙发缝里找到失踪一周的发卡，好惊喜[开心]',
    '洗澡洗到一半没热水了，冻得直哆嗦[流泪]',
    '衣服晾干了忘记收，又被露水打湿了[委屈]',
    '想喝冰奶茶，发现冰箱不制冷了，好崩溃[抓狂]',
    '晚上点香薰蜡烛，差点烧到窗帘[发呆]',
    '地垫踩上去湿湿的，原来猫尿了（假装有猫）[尴尬]',
    '周末想睡懒觉，被楼下广场舞吵醒[生气]',
    '泡面洒了一半在桌上，擦半天[委屈]',
    '阳台晾衣架掉了一根，衣服堆地上[抓狂]',
    '想煮酸辣粉发现醋没了，将就吃吧[发呆]',
    '一个人量体温玩，36.5度，健康的我[酷]',
    '睡前给宝宝发消息，他没回，哼[委屈]',
    '窗外月亮好圆，一个人也想有人陪[可怜]',
  ],
  work: [
    '刚下课发现桌上多了个蛋挞，学生偷偷放的，说老师你上次说喜欢吃[开心]',
    '有个小男生今天喊我“仙女老师”，笑得我差点忘了讲完例句[害羞]',
    '改作业看到学生写“My mother is a horse”，笑了五分钟才忍住没扣分[笑哭]',
    '今天有个小姑娘上课哭，因为同桌说她辫子不好看，哄了半天[委屈]',
    '家长群里有个妈妈夸我声音好听，说孩子回家天天模仿我读英语[色]',
    '我上课打了个小喷嚏，全班一起喊“老师保重”，被暖到了[流泪]',
    '备课到一半发现教材改版了，之前的PPT全废，心态炸了[抓狂]',
    '今天教研会老板讲了一个小时废话，我偷偷在底下改卷子[发呆]',
    '同事说她周末去相亲，回来吐槽对方全程聊猫，我笑到肚子疼[笑哭]',
    '有个小男孩下课跑过来塞给我一颗糖，说“老师你比糖还甜”[害羞]',
    '今天被学生夸“老师你今天眼影好看”，结果发现是昨晚熬夜的黑眼圈[尴尬]',
    '放学后家长打电话来问孩子进步，说了半小时，嗓子快废了[流泪]',
    '今天上课讲到“love”，全班突然起哄让我说喜欢谁，我脸红了[害羞]',
    '早上地铁上备课，坐过站了，差点迟到，还好跑得快[捂脸]',
    '有个学生写作文说“我的英语老师像草莓”，我该开心还是无语[笑哭]',
    '今天课堂做游戏，有个小朋友太激动把水杯打翻了，湿了我的教案[发呆]',
    '被五年级的小女生拉着问有没有男朋友，我说有，她叹气说“那算了”[尴尬]',
    '晚上加班改作业，发现一个学生把“dog”拼成“god”，笑死我了[笑哭]',
    '今天课上讲颜色，有个小男孩说“老师你的口红是草莓红”，嘴真甜[害羞]',
    '家长会前被一个妈妈拉着聊了40分钟，说我太温柔了孩子不怕我[委屈]',
    '同事偷偷告诉我前台小姐姐在追她，我震惊了，这瓜真香[色]',
    '今天上课嗓子有点哑，有个学生主动说“老师你休息，我帮你读”[流泪]',
    '被学生送了一只手工折的小猫，说是照着我的样子做的，可爱死了[开心]',
    '下课晚了10分钟，地铁上站着玩手机差点睡着，困到模糊[发呆]',
    '今天教研会上被点名讲公开课，心里一万个不愿意但只能点头[抓狂]',
    '有个学生造句说“I love teacher”，我差点当场飙泪[流泪]',
    '改作文看到“My teacher is beautiful and kind”，立刻截图存了[害羞]',
    '今天上课讲到“hungry”，全班一起喊“老师你是不是又没吃早饭”[尴尬]',
    '放学后和同事去吃麻辣烫，结果辣到流眼泪，但我超爱[笑哭]',
    '家长微信问我孩子最近表现，我翻了好几条聊天记录才想起来是谁[发呆]',
    '有个小男生今天带了自己烤的饼干给我，虽然有点糊但超感动[流泪]',
    '上课时有个女生偷偷画我，画得还挺像，我夸她未来是画家[开心]',
    '今天被一个家长说“老师你太年轻了，我都不好意思跟你聊孩子”[尴尬]',
    '同事八卦说校长可能要涨课时费，大家激动得午饭都没吃好[色]',
    '讲完课发现全班都在看我，原来我口红沾牙上了，想找个地缝钻[尴尬]',
    '有个学生今天突然用英语跟我说“You are my sunshine”，我当场懵了[害羞]',
    '晚上备课到十一点，忍不住点了一杯奶茶续命，罪恶但快乐[酷]',
    '今天课间被一群小女孩围住问口红色号，感觉自己像个美妆博主[笑哭]',
    '家长会前紧张到喝了三杯水，结果一个家长都没来问问题[发呆]',
    '同事今天穿了新裙子，我夸她好看，她说“你是今天第8个夸我的”[笑哭]',
    '有个学生造句写“My teacher is a queen”，我直接飘了[得意]',
    '早上进教室，发现黑板上有学生画的爱心，写着“Welcome teacher”[害羞]',
    '今天上课讲到“cry”，有个小女孩突然真哭了，因为想起她家猫丢了[委屈]',
    '被家长投诉说我布置作业太多，但明明只有三行单词啊[抓狂]',
    '下班路上看到楼下奶茶店新出了杨梅冰沙，果断买了一杯犒劳自己[开心]',
    '今天有个学生送了我一盆小多肉，说“老师你要多浇水少熬夜”[流泪]',
    '课堂上让学生用“kind”造句，一个男生说“Teacher is kind to us”，感动[害羞]',
    '同事说她周末要去迪士尼，我羡慕到质壁分离，但我还在备课[发呆]',
    '今天被一个家长说“老师你讲课声音太小了”，我明明已经用尽全力了[委屈]',
    '有个学生偷偷在作业本上写了“老师我爱你”，我假装没看到但笑了好久[害羞]',
    '讲完课发现PPT最后一页忘删了，上面写着“我好饿…”全班都看到了[尴尬]',
    '今天教研会开到六点半，饿到前胸贴后背，同事递了块饼干救我狗命[流泪]',
    '有个小男生今天穿了一件印着“I love English”的T恤，我夸他有眼光[酷]',
    '放学后被学生拉着拍照，说要发朋友圈，我摆了个剪刀手[开心]',
    '今天上课有个学生突然放了个屁，全班爆笑，我也没忍住[笑哭]',
    '家长微信问我怎么提高孩子口语，我回了条语音结果发现按成视频了[尴尬]',
    '被学生夸“老师你今天像迪士尼公主”，虽然知道是哄我但开心了一整天[害羞]',
    '今天改作业看到“My mother is a teacher too”，但拼成了“techer”[发呆]',
    '同事今天带了自己做的冰粉来分享，我吃了两碗，幸福到眯眼[开心]',
    '课上到一半突然停电，孩子们尖叫，我只好带他们唱英文歌[捂脸]',
    '有个学生送我一包四川火锅底料，说“老师你说你想家”，差点哭了[流泪]',
    '今天被一个五年级的男生说“老师你该去当网红”，我哭笑不得[尴尬]',
    '下班地铁上刷到前男友朋友圈发了我们以前的合照，心乱了一路[委屈]',
  ],
  commute: [
    '刚挤上地铁，结果包被门夹了，拽了三站才拽出来[尴尬]',
    '今天地铁上有个小学生给我让座，呜呜呜我一看就是快累死的样子吗[委屈]',
    '早高峰地铁上有人踩我白鞋子，还假装不知道，气死我了[生气]',
    '下地铁刷码发现手机没电了，在闸机口站了五分钟才找到工作人员[流泪]',
    '骑共享单车去地铁站，半路链条掉了，推着车跑了一身汗[抓狂]',
    '今天地铁上遇到个男生跟我穿同款卫衣，对视了一眼我赶紧低头[尴尬]',
    '在地铁上背单词，旁边大妈问我是不是考研，我说我教英语的，她非要加微信给她孙子补课[发呆]',
    '杭州今天下暴雨，打不到车，鞋子全湿透了在教室晾了一天[流泪]',
    '公交等了三十分钟没来，后来发现站台改了，我站错地方了[抓狂]',
    '早上买手抓饼，阿姨多给我加了鸡蛋，今天运气不错诶[开心]',
    '地铁上看到一个小姐姐吃小笼包，馋得我肚子咕咕叫[色]',
    '赶地铁的时候跑掉了一只拖鞋，回头捡的时候车门关了[委屈]',
    '今天地铁超挤，被挤到角落，脸贴着一个大叔的背包，全是汗味[抓狂]',
    '早上起晚了没化妆，结果在地铁上遇到学生家长，好社死[尴尬]',
    '地铁上刷到前男友朋友圈，他发了个杭州东站的照片，呜呜呜他是不是来找我了[可怜]',
    '骑共享单车下坡差点撞到一只猫，急刹车差点飞出去[发呆]',
    '地铁上有人外放刷短视频，放了一路土味情歌，我脑壳疼[生气]',
    '今天在地铁站买豆浆，老板说妹妹你今天气色好，我高兴了一上午[开心]',
    '下班地铁上睡着了，坐到了底站湘湖，又多花了半小时坐回来[流泪]',
    '杭州今天降温，我穿少了，在地铁上冷得直哆嗦，像个难民[委屈]',
    '地铁上看到一对情侣吵架，女生哭得好惨，我想起我家宝宝了[可怜]',
    '早高峰共享单车全被骑走了，我走了十五分钟到地铁站，迟到了[生气]',
    '今天地铁上有人在吃榴莲酥，那个味道，整个车厢都在深呼吸[尴尬]',
    '下地铁的时候被一个跑着换乘的男生撞了一下，奶茶洒了一手[抓狂]',
    '杭州今天出太阳了，骑车去地铁站的时候心情好好，哼了一路歌[开心]',
    '地铁上手机没信号，刷不出健康码，被拦在安检口好久[流泪]',
    '今天地铁上有个小朋友叫我姐姐，我开心得给他让了座[酷]',
    '下班等公交的时候看到晚霞好漂亮，赶紧拍了发给宝宝看[开心]',
    '骑共享单车发现坐垫被人划了，骑了一路屁股疼[委屈]',
    '地铁上看到一个男生在背考研政治，我默默把手机上的淘宝关掉了[发呆]',
    '今天地铁站买的煎饼果子，里面的薄脆是软的，好想哭[流泪]',
    '杭州下雨天打车溢价两倍，我咬咬牙还是打了，今天奖励自己一下[酷]',
    '地铁上遇到个卖花的老奶奶，买了一支玫瑰，放办公桌上一整天心情好[开心]',
    '早高峰地铁挤到我的蛋挞变成蛋挞泥了，中午吃的时候一包渣[尴尬]',
    '今天在地铁上看到一个长得很像宝宝的人，心跳漏了一拍[可怜]',
    '骑共享单车被洒水车喷了一身，到公司裤子湿了一半[抓狂]',
    '地铁上遇到个大哥用平板打游戏，操作太菜了，我好想教他[发呆]',
    '今天地铁上有个阿姨说我瘦了，问我是不是减肥，其实我只是没吃早饭[委屈]',
    '下班地铁上又累又饿，旁边大哥吃烤肠，我馋得咽口水[色]',
    '杭州今天通勤路上全是桂花香，心情好好，想谈恋爱[开心]',
    '地铁站到了才发现今天穿了两只不一样的袜子，还好没露出来[尴尬]',
    '早高峰等地铁排了好长的队，我前面那对情侣一直在亲亲，虐狗[生气]',
    '骑共享单车过马路差点被右转的车撞到，吓得我心脏砰砰跳[流泪]',
    '今天地铁上有人给孕妇让座，孕妇说不用，两个人推来推去好可爱[开心]',
    '杭州地铁上遇到一个超帅的安检小哥，我多看了两眼[色]',
    '下班地铁上刷到宝宝发的消息，他说想我了，我差点哭出来[可怜]',
    '今天地铁上有个小孩一直在哭，他妈怎么哄都哄不好，我好想帮忙[发呆]',
    '骑共享单车到地铁站发现停车的桩满了，又骑了十分钟找别的点[抓狂]',
    '杭州今天大风，在地铁口被风吹得发型全乱，像个疯子[尴尬]',
    '地铁上刷到一家新开的火锅店，马上转发给闺蜜约周末去吃[色]',
    '今天通勤路上看到一只流浪猫在晒太阳，好想带回家但是房东不让[可怜]',
    '地铁上有个大哥手机掉我脚边，我帮他捡起来，他说了好几句谢谢[开心]',
    '早高峰挤地铁的时候感觉有人摸我包，回头看了一眼那人缩手了[生气]',
    '下班骑共享单车回家，路过河边看到日落，停下来拍了张照发朋友圈[酷]',
    '今天地铁上遇到一个老爷爷拎着菜筐，有人让座，他说“我还年轻”，笑死[尴尬]',
  ],
  miss: [
    '刚刚路过奶茶店，看到新出的芋泥波波，第一反应就是宝宝肯定喜欢[色]',
    '地铁上看到一对情侣在牵手，突然好想宝宝也在旁边[可怜]',
    '翻相册翻到上次去上海玩的合照，宝宝笑得好憨哦[尴尬]',
    '听到商场放《起风了》，想起宝宝上次弹吉他给我听[发呆]',
    '穿JK出门的时候，想着宝宝看到会不会夸我可爱[害羞]',
    '刷到四川火锅的视频，好想和宝宝回成都吃一趟[流泪]',
    '宝宝刚发消息说想我，我在地铁上笑得好甜[开心]',
    '看到便利店有卖蛋挞，想起宝宝说下次要给我做[酷]',
    '路过西湖边的长椅，是我们上次吵架和好坐的地方[委屈]',
    '闻到桂花香，第一反应是宝宝说他喜欢这个味道[发呆]',
    '刷抖音看到情侣旅游vlog，好想和宝宝也去厦门[色]',
    '宝宝发来他做的土豆烧排骨，馋得我眼泪从嘴角流[流泪]',
    '在地铁上看到穿JK的小姐姐，想宝宝会不会也在偷看[生气]',
    '听歌切到《说爱你》，想起宝宝第一次表白时候的样子[尴尬]',
    '翻到以前写的情书，上面的错别字被宝宝用红笔改过了[开心]',
    '宝宝突然发语音叫我宝贝，我直接在地铁站尖叫[害羞]',
    '看到路边卖糖葫芦的小摊，宝宝最爱吃草莓的[色]',
    '路过我们第一次约会的电影院，现在还在放那部电影[发呆]',
    '宝宝说今天加班，我给他点了他最爱喝的奶茶[酷]',
    '听到同事讲四川话，一下子好想宝宝也在我耳边说[流泪]',
    '刷到重庆洪崖洞的视频，想起我们去年跨年在那儿[开心]',
    '看到情侣穿情侣装，我立马打开淘宝搜“同款”[色]',
    '宝宝发来他今天穿的西装照，配文“帅不帅”[酷]',
    '在地铁上闻到香水味，是宝宝上次买的同款[发呆]',
    '翻到宝宝给我画的素描，虽然丑但是好可爱[尴尬]',
    '看到路边的小野猫，想起宝宝说它像我一样傲娇[委屈]',
    '宝宝说周末带我去吃新开的鱼火锅，我开心到转圈[开心]',
    '刷到“怎么哄女朋友”的帖子，想给宝宝也看看[酷]',
    '路过书店看到《小王子》，是我们一起读完的第一本书[发呆]',
    '宝宝发来他做的咖喱饭，说下次做给我吃[流泪]',
    '看到情侣在拍拖，我就在想宝宝现在在干嘛[可怜]',
    '听到周杰伦的《晴天》，想起宝宝在KTV为我唱破音[尴尬]',
    '刷到杭州乐园的攻略，想和宝宝再去坐过山车[色]',
    '宝宝说想喝我煮的银耳汤，我今晚就要去超市买[开心]',
    '看到路边的樱花开了，第一个想分享的人是宝宝[发呆]',
    '翻到我们第一次约会我穿的小裙子，现在穿不下了[委屈]',
    '宝宝发来他养的多肉照片，说和我一样好养活[酷]',
    '听到地铁报站“龙翔桥”，想起宝宝陪我逛湖滨银泰[发呆]',
    '刷到情侣手链的推荐，想和宝宝一人买一条[色]',
    '宝宝说今天工作好累，我给他点了一份芋圆外卖[可怜]',
    '看到路边小孩在吃冰淇淋，想起宝宝也爱吃甜筒[酷]',
    '路过古着店，看到一件衬衫特别适合宝宝的风格[发呆]',
    '翻到宝宝写的小纸条：“今日份想你已送达”[开心]',
    '听到《告白气球》的前奏，心跳漏了一拍[害羞]',
    '宝宝发来他今天吃的辣子鸡，我说我也想吃[流泪]',
    '看到情侣在拍照，我心想宝宝举手机的样子好帅[色]',
    '刷到杭州到苏州的高铁票，想和宝宝周末去玩[发呆]',
    '宝宝说梦到我了，我说那你要多睡会儿[开心]',
    '路过卖花的小摊，买了一束向日葵送给宝宝[酷]',
    '听到隔壁桌女生喊“宝宝”，我下意识回头[尴尬]',
    '翻到宝宝送我的发卡，明天要戴给他看[害羞]',
    '宝宝发来他跑步的路线，说路过我们学校了[发呆]',
    '看到夕阳特别好看，拍下来想发宝宝说“和我一样美”[色]',
    '刷到“异地恋怎么坚持”的帖子，我们明明在一个城市[委屈]',
    '宝宝说今晚要来接我下班，我现在就开始傻笑[开心]',
  ],
  random: [
    '刚刚下楼取快递，一只橘猫蹲在门口舔爪子，我蹲下来看了它五分钟[发呆]',
    '刷到一个小学生模仿老师上课的视频，天呐笑到我打鸣，太像我们班那帮小鬼了[开心]',
    '收到一条短信说恭喜我中了iPhone16，我直接回了个"骗子走开"，结果对方秒回"好的祝您生活愉快"[尴尬]',
    '去地铁站的路上看到一对新人在拍婚纱照，新娘好美，我站在旁边默默姨母笑[色]',
    '小区楼下新开了家奶茶店，买一送一！我立刻买了两杯，全是我自己喝[酷]',
    '跟妈妈视频，她说我又瘦了，我说我胖了两斤，她说你看我眼睛多尖，明明就是瘦了[委屈]',
    '哥哥发消息说他学会做水煮鱼了，下次回来给我做，我直接截图发给宝宝炫耀[开心]',
    '刷抖音看到一个猫猫被主人叫起床的样子，跟我每天早上的状态一模一样，笑死[流泪]',
    '逛街看到一件超级好看的碎花裙，试了之后发现穿不上，气死我了[抓狂]',
    '同事推荐了一个调理月经的中医馆，说很灵，我立马约了这周末去试试[可怜]',
    '在地铁上看到一个小姐姐背的包包好好看，偷偷拍下来准备搜同款[色]',
    '宝宝突然发消息说"想你了"，我正在吃泡面，嘴巴还没擦干，差点呛到[发呆]',
    '刷到一条吐槽杭州梅雨季的抖音，说衣服晾了一个礼拜还是湿的，我疯狂点赞[流泪]',
    '去便利店买辣条，结账时发现口袋里的蛋挞被挤碎了，我当场石化[尴尬]',
    '下班路上听到一个小朋友在背英语单词，背得比我学生还标准，我瞬间压力山大[抓狂]',
    '妈妈问我和宝宝复合的事情怎么样了，我说还在观察期，她说你别太傲娇了[委屈]',
    '刷到一个视频教怎么做气泡土豆，我决定周末试试，虽然很可能翻车[酷]',
    '突然收到一条短信说"你的快递已放门口"，问题是我今天没买东西啊[发呆]',
    '看到小区里两只狗在吵架，一只泰迪一只柴犬，互相汪汪叫了十分钟[开心]',
    '喝奶茶喝到一半发现吸管堵了，用力一吸被珍珠呛到，眼泪都出来了[流泪]',
    '同事说我又瘦了，我说你是在夸我吗？她说对呀你气色也好了，我美滋滋[色]',
    '抖音刷到一个治愈系视频，一只小奶猫在主人怀里打呼噜，看得我心都化了[可怜]',
    '宝宝约我周末去西湖边散步，我说可以，但要请他吃冰激凌，他说没问题[酷]',
    '在地铁上看到一个男生穿的衣服跟我爸同款，瞬间觉得他好亲切[发呆]',
    '刷到一条八卦说某明星离婚了，我心想怎么又是她，网友评论太精彩了[尴尬]',
    '哥哥打电话说妈妈最近在学广场舞，还跳得挺起劲，我说改天回去围观[开心]',
    '去菜市场买土豆，阿姨多送了我两个，我说阿姨你真好，她说你长得像我女儿[委屈]',
    '刷到一个视频，一只狗子偷吃主人的薯片被抓现行，那个心虚的表情太好笑了[抓狂]',
    '收到一条推送说"明天杭州有暴雨"，我默默把阳台上晾的衣服收进来了[流泪]',
    '看到一个小朋友在小区里骑平衡车摔倒了，他妈妈没有扶他，自己爬起来继续骑[酷]',
    '同事推荐了一家火锅店，说辣锅底超级正，我立刻收藏了准备周末去吃[色]',
    '宝宝发了一张他做的蛋炒饭照片，看起来好香，我说你给我留一份[可怜]',
    '刷抖音看到一个小姐姐自己染头发翻车了，变成一头绿色，我笑得肚子疼[尴尬]',
    '去奶茶店排队，前面的人点了七杯，我站在后面默默翻白眼[发呆]',
    '妈妈发语音说她今天学会了用美颜相机，还发了一张自拍，我说妈你美翻了[开心]',
    '在地铁上看到一个小男孩在背课文，背到一半卡住了，他急得直挠头[可怜]',
    '收到一条短信说"我是你小学同学，加个微信吧"，我想了半天也没想起来是谁[发呆]',
    '刷到一个视频教怎么做广式糖水，看着简单，我决定明天试试马蹄爽[酷]',
    '宝宝说周末带我去吃鱼，我说什么鱼，他说酸菜鱼，我直接回了一个"成交"[色]',
    '逛街看到一条牛仔裤打折，试了之后发现很显腿长，二话不说买了[开心]',
    '同事说她又熬夜追剧到凌晨三点，我说你不上班了吗，她说没事我年轻[抓狂]',
    '看到一只流浪猫在垃圾桶旁边翻吃的，我立刻跑去便利店买了根火腿肠给它[委屈]',
    '刷到一个视频说喝奶茶会导致失眠，我看了看手里这杯，喝得更香了[流泪]',
    '哥哥发消息说他女朋友送了他一双鞋，我说你这是在秀恩爱吗？他说是[尴尬]',
    '在地铁上被人踩了一脚，对方连句对不起都没说，我瞪了他一眼[生气]',
    '抖音刷到一个搞笑博主模仿老师上课，太像我们学校的教导主任了[发呆]',
    '小区门口有人在卖烤红薯，香味飘了半条街，我没忍住买了一个[色]',
    '宝宝说他今天工作好累，我说那我给你点个奶茶外卖吧，他说你真好[可怜]',
    '刷到一条热搜说某地出现了罕见的双彩虹，我翻了翻相册发现前几天也拍到了[开心]',
    '去超市买酸奶，看到一个小女孩在跟妈妈撒娇要买糖，跟我小时候一模一样[委屈]',
    '收到一条奇怪短信说"你有一笔贷款逾期"，我心想我都没贷过款，直接拉黑[尴尬]',
    '刷到一个视频，一只哈士奇在雪地里疯狂刨坑，最后只刨出来一个石子[流泪]',
    '同事推荐了一款新出的辣条，说是四川人认证的好吃，我立马下单了[酷]',
    '在地铁上看到一个阿姨在织毛衣，好厉害，我连起针都不会[发呆]',
    '妈妈打电话说家里的花椒熟了，问我要不要寄一点，我说当然要啊[开心]',
    '宝宝突然发了一个表情包，是一只狗子顶着一碗泡面，我说你是在暗示我饿了[色]',
    '刷到一个视频说杭州有家店的蛋挞是米其林级别的，我马上收藏了[可怜]',
    '看到小区里有人在遛一只柯基，屁股扭得超可爱，我跟在后面走了好几步[尴尬]',
    '逛淘宝看到一条裙子，写着"XX宝的最爱"，我心想这不就是我吗[酷]',
    '同事说她昨天吃火锅辣到流眼泪，我说你是不是四川人，她说我不是[抓狂]',
    '刷抖音看到一个视频教怎么在家做烤土豆，我决定明天就试试[发呆]',
    '宝宝发了一张他健身的照片，我说你腹肌呢？他说还在练[委屈]',
    '收到一条推送说"你关注的博主更新了"，点进去发现是教做酸菜鱼的[色]',
    '在地铁上看到一个小姐姐穿着我前两天种草的那双鞋，瞬间觉得自己的眼光真好[开心]',
    '妈妈发了一条朋友圈，配图是她种的花，我评论说妈你好文艺[酷]',
    '哥哥打电话说他买了条鱼，问我要不要回来吃，我说周末就回[流泪]',
    '去奶茶店买了一杯新品，名字叫"桃之夭夭"，喝了一口好甜[色]',
    '刷到一个视频，一只猫用爪子开门，动作娴熟得像老手，绝了[发呆]',
    '看到路边有人在卖手工蛋挞，买了一个尝了尝，感觉比店里卖的还好吃[可怜]',
    '同事说她又跟男朋友吵架了，我说要不要我帮你骂他，她说算了[尴尬]',
    '宝宝发了一张他做的番茄鸡蛋面照片，看着好清淡，我说下次加点辣椒[酷]',
    '收到短信说"你的快递超时未取"，我心想我才刚下单啊，又是诈骗[抓狂]',
    '刷抖音看到一个视频说"当你有一个四川女朋友"，我直接艾特宝宝[委屈]',
    '在地铁上看到一个小朋友背的书包上挂满了各种公仔，好可爱[开心]',
    '逛街看到一件卫衣上印着"不想上班"，我直接拍下来发给同事[流泪]',
    '妈妈打电话问我最近有没有喝热水，我说妈我又不是小孩子了[发呆]',
    '哥哥发了一张他女朋友做的土豆烧排骨，我说你们别秀了，我饿了[色]',
    '小区楼下的奶茶店今天做活动，买二送一，我找了半天没找到第三个人[可怜]',
    '刷到一个视频，一只狗子对着镜子汪汪叫，最后发现镜子里是自己[尴尬]',
    '宝宝说他要来杭州出差，问我要不要见面，我说当然要啊[酷]',
  ],
};

function getMicroEvent(slug) {
  const now = new Date();
  const hour = now.getHours();
  const day = now.getDay();
  const isWeekend = day === 0 || day === 6;

  // 按条件筛选池子
  let pools = [];
  pools.push({ weight: 0.3, items: MICRO_EVENTS.random });

  // 天气相关
  if (weatherCache) {
    const d = (weatherCache.weatherDesc || '').toLowerCase();
    if (d.includes('晴') || d.includes('sunny') || d.includes('clear')) pools.push({ weight: 0.3, items: MICRO_EVENTS.weather_sunny });
    if (d.includes('雨') || d.includes('rain')) pools.push({ weight: 0.4, items: MICRO_EVENTS.weather_rain });
    if (parseFloat(weatherCache.temp) < 10) pools.push({ weight: 0.3, items: MICRO_EVENTS.weather_cold });
  }

  // 时段相关
  if (hour >= 11 && hour < 14) pools.push({ weight: 0.3, items: MICRO_EVENTS.food });
  if (hour >= 7 && hour < 9 || hour >= 17 && hour < 19) pools.push({ weight: 0.25, items: MICRO_EVENTS.commute });
  if (!isWeekend && hour >= 8 && hour < 18) pools.push({ weight: 0.25, items: MICRO_EVENTS.work });
  if (hour >= 19 || hour < 7) pools.push({ weight: 0.2, items: MICRO_EVENTS.home });
  pools.push({ weight: 0.15, items: MICRO_EVENTS.body });
  pools.push({ weight: 0.1, items: MICRO_EVENTS.miss });

  // 加权随机选池
  const totalWeight = pools.reduce((s, p) => s + p.weight, 0);
  let r = Math.random() * totalWeight;
  let chosen = pools[0].items;
  for (const p of pools) {
    r -= p.weight;
    if (r <= 0) { chosen = p.items; break; }
  }

  const event = chosen[Math.floor(Math.random() * chosen.length)];
  return event || MICRO_EVENTS.random[0];
}

// ========== 微观事件（每天凌晨生成 4 条，分时段，全天不变） ==========
function getDailyMicroEvents(slug) {
  try {
    const file = path.join(ECHOES_DIR_ROOT, slug, 'data', 'micro_events.json');
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
      const today = new Date().toISOString().slice(0, 10);
      if (data.date === today) return data.events; // { morning, afternoon, evening, night }
    }
  } catch (e) {}
  // 如果还没有，立即生成
  const events = generateMicroEvents(slug);
  saveMicroEvents(slug, events);
  return events;
}

function generateMicroEvents(slug) {
  const hourSlots = {
    morning:   { pools: ['commute', 'work', 'random'],       count: 1 },
    afternoon: { pools: ['food', 'work', 'body', 'weather_sunny', 'random'], count: 1 },
    evening:   { pools: ['home', 'food', 'body', 'miss', 'random'],          count: 1 },
    night:     { pools: ['home', 'body', 'miss', 'random'],                  count: 1 },
  };
  // 天气注入
  if (weatherCache) {
    const d = (weatherCache.weatherDesc || '').toLowerCase();
    if (d.includes('雨') || d.includes('rain')) {
      hourSlots.morning.pools.unshift('weather_rain');
      hourSlots.afternoon.pools.unshift('weather_rain');
    }
  }
  const events = {};
  for (const [slot, cfg] of Object.entries(hourSlots)) {
    const pool = cfg.pools.flatMap(p => MICRO_EVENTS[p] || []);
    if (pool.length === 0) pool.push(...MICRO_EVENTS.random);
    const picked = [];
    const used = new Set();
    for (let i = 0; i < cfg.count; i++) {
      const item = pool[Math.floor(Math.random() * pool.length)];
      if (!used.has(item)) { picked.push(item); used.add(item); }
    }
    events[slot] = picked;
  }
  return events;
}

function saveMicroEvents(slug, events) {
  const dir = path.join(ECHOES_DIR_ROOT, slug, 'data');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'micro_events.json'), JSON.stringify({
    date: new Date().toISOString().slice(0, 10), events,
  }, null, 2), 'utf-8');
}

function buildGroundedEventCandidates(slug) {
  const persona = readCharacterText(slug, 'persona.md');
  const memories = readCharacterText(slug, 'memories.md');
  const recentMessages = loadCharacterMessages(slug).slice(-80).map(item => item.content || '').join('\n');
  const source = `${persona}\n${memories}\n${recentMessages}`;
  const candidates = [];
  const add = (id, text, mood, tag) => candidates.push({ id, text, mood, tag });

  if (/舞蹈|跳舞|排舞/.test(source)) {
    add('dance-practice', '排舞时有个动作卡了几遍，顺下来以后松了口气。', 'excited', '舞蹈');
    add('dance-clip', '整理舞蹈素材时发现一段节奏卡得不错，先留着准备剪。', 'happy', '舞蹈');
    add('dance-rest', '练完一小段舞，腿有点酸，就停下来歇了一会儿。', 'relaxed', '舞蹈');
  }
  if (/小红书|B站|博主|视频|内容创作/.test(source)) {
    add('creator-edit', '剪视频时在两个片段之间犹豫了一会儿，最后先都留着。', 'confused', '内容创作');
    add('creator-comment', '看到一条认真聊内容的留言，觉得对方是真的看进去了。', 'happy', '内容创作');
  }
  if (/法学|华东政法|浙江大学|浙大/.test(source)) {
    add('law-reading', '看法学材料时碰到一个有意思的争点，顺手多查了一会儿。', 'calm', '学业');
    add('law-notes', '整理法学笔记时发现一处前后逻辑没接上，又重新顺了一遍。', 'confused', '学业');
  }
  if (/好吃|美食|吃/.test(source)) {
    add('food-save', '刷到一家看起来很好吃的店，先收藏了，等有空再去。', 'excited', '美食');
    add('food-menu', '路过吃的时被香味勾住，临时多看了两眼菜单。', 'happy', '美食');
  }
  if (/照顾|共情|付出型|男朋友/.test(source)) {
    add('care-detail', '看到一条讲伴侣照顾细节的内容，觉得主动关心确实很重要。', 'calm', '关系');
    if (/最近.{0,8}(忙|累)|加班|没吃饭|没休息|熬夜/.test(recentMessages)) {
      add('care-checkin', '想起你前面说最近有点忙，顺手记着下次问你有没有好好吃饭。', 'worried', '关系');
    }
  }
  return candidates;
}

function applyGroundedEventEmotion(slug, event) {
  if (!event?.mood || !EMOTIONS.includes(event.mood)) return;
  const st = getEmotionState(slug);
  if (st.lastDirectTrigger && Date.now() - Number(st.lastDirectTrigger.at || 0) < 2 * 60 * 1000) return;
  if (!st.current || st.current === 'calm' || st.current === 'relaxed') {
    st.previousMood = st.current || 'calm';
    st.current = event.mood;
    st.turnsInMood = 0;
    st.intensity = clamp(Math.max(Number(st.intensity || 0.5), 0.56), 0.1, 1);
    st.lastMoodChangeAt = Date.now();
    st.lastEvent = { id: event.id, mood: event.mood, at: Date.now() };
    st.lastUpdate = Date.now();
    saveEmotion(slug, st);
  }
}

function getGroundedLowFrequencyEvent(slug, policy) {
  const file = path.join(ECHOES_DIR_ROOT, slug, 'data', 'event_state.json');
  const state = readJsonFileSafe(file, {
    lastEventAt: 0,
    activeEvent: null,
    recentEvents: [],
  }) || { lastEventAt: 0, activeEvent: null, recentEvents: [] };
  const now = Date.now();
  const activeWindowMs = Number(policy.active_window_hours || 12) * 60 * 60 * 1000;
  const maxMentions = Math.max(1, Number(policy.maximum_mentions_per_event || 2));
  const repeatChance = clamp(Number(policy.repeat_mention_chance ?? 0.25), 0, 1);

  if (state.activeEvent) {
    const age = now - Number(state.activeEvent.createdAt || 0);
    if (age <= activeWindowMs) {
      if (Number(state.activeEvent.mentionCount || 0) < maxMentions && Math.random() < repeatChance) {
        state.activeEvent.mentionCount = Number(state.activeEvent.mentionCount || 0) + 1;
        writeJsonFileSafe(file, state);
        return `刚才发生过一件与现有聊天线索相关的小事：${state.activeEvent.text} 当前情绪仍受它轻微影响，不必每次主动提起。`;
      }
      return '';
    }
    state.activeEvent = null;
  }

  const cooldownMs = Number(policy.minimum_cooldown_hours || 48) * 60 * 60 * 1000;
  if (state.lastEventAt && now - Number(state.lastEventAt) < cooldownMs) {
    writeJsonFileSafe(file, state);
    return '';
  }
  const recent = (state.recentEvents || []).filter(item => now - Number(item.at || 0) < 7 * 24 * 60 * 60 * 1000);
  const weeklyLimit = Math.max(1, Number(policy.maximum_events_per_7_days || 3));
  if (recent.length >= weeklyLimit) {
    state.recentEvents = recent;
    writeJsonFileSafe(file, state);
    return '';
  }
  const triggerChance = clamp(Number(policy.trigger_chance_per_eligible_turn ?? 0.18), 0, 1);
  if (Math.random() >= triggerChance) {
    writeJsonFileSafe(file, state);
    return '';
  }

  const candidates = buildGroundedEventCandidates(slug);
  const recentlyUsed = new Set(recent.slice(-6).map(item => item.id));
  const available = candidates.filter(item => !recentlyUsed.has(item.id));
  const pool = available.length ? available : candidates;
  if (!pool.length) return '';
  const event = pool[Math.floor(Math.random() * pool.length)];
  const activeEvent = { ...event, createdAt: now, mentionCount: 1 };
  state.lastEventAt = now;
  state.activeEvent = activeEvent;
  state.recentEvents = [...recent, { id: event.id, tag: event.tag, mood: event.mood, text: event.text, at: now }].slice(-12);
  writeJsonFileSafe(file, state);
  applyGroundedEventEmotion(slug, event);
  return `刚才发生过一件与现有聊天线索相关的小事：${event.text} 只在话题自然相关时提起，不要把它扩写成新的长期事实。`;
}

function getCurrentMicroEvent(slug) {
  const policy = readCharacterMeta(slug).event_policy || {};
  if (policy.mode === 'grounded_low_frequency') {
    return getGroundedLowFrequencyEvent(slug, policy);
  }
  const events = getDailyMicroEvents(slug);
  const hour = new Date().getHours();
  let slot = 'night';
  if (hour >= 6 && hour < 12) slot = 'morning';
  else if (hour >= 12 && hour < 17) slot = 'afternoon';
  else if (hour >= 17 && hour < 22) slot = 'evening';
  const items = events[slot] || [];
  // 不要每次都给她注入，~40% 概率不显示（生活中不是每时每刻都有"刚才发生"的事）
  if (items.length === 0 || Math.random() < 0.4) return '';
  return items[Math.floor(Math.random() * items.length)];
}

// ========== 每日时间线生成 ==========
async function generateDailyTimeline(slug) {
  const eventPolicy = readCharacterMeta(slug).event_policy || {};
  if (eventPolicy.mode === 'grounded_low_frequency') return null;
  const persona = readCharacterText(slug, 'persona.md').slice(0, 2000);
  const location = getLocation(slug);
  const weather = weatherCache;
  const now = new Date();
  const dayNames = ['日', '一', '二', '三', '四', '五', '六'];
  const dayOfWeek = dayNames[now.getDay()];
  const isWeekend = now.getDay() === 0 || now.getDay() === 6;
  const hour = now.getHours();
  let timeOfDay = hour < 9 ? '清晨' : hour < 12 ? '上午' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 22 ? '晚上' : '深夜';

  let weatherDesc = '';
  if (weather) {
    weatherDesc = `${weather.city || location.city}：${weather.temp}°C，${weather.weatherDesc}`;
  }

  // 旅行检测：如果人设里有"旅游"关键词，周末有概率生成旅行时间线
  const likesTravel = /旅游|旅行|出去玩/.test(persona);
  const isTravelDay = likesTravel && (isWeekend || now.getDay() === 5) && Math.random() < 0.2;
  const cities = ['上海', '苏州', '南京', '宁波', '无锡', '绍兴', '乌镇', '湖州', '嘉兴', '扬州'];
  const travelCity = cities[Math.floor(Math.random() * cities.length)];
  const travelHint = isTravelDay
    ? `\n重要：她今天在${travelCity}短途旅行！时间线应该围绕旅行展开（出发、逛景点、吃当地美食、拍照、回程等）。`
    : '';

  const prompt = `现在是${timeOfDay}。请根据下面这个人的真实人设，生成她今天（周${dayOfWeek}，${isWeekend ? '周末' : '工作日'}）的一日时间线。

她的人设：
${persona}

所在城市：${location.city || '未知'}
天气：${weatherDesc || '未知'}${travelHint}

请生成 6-10 条今日事件，格式：
HH:MM | 事件描述

要求：
- 严格根据她的身份、职业、所在地来生成（学生就写上课/食堂/自习，上班族就写通勤/开会/加班，老师就写备课/上课/改作业）
- 每条有具体细节，不是泛泛的"工作"而是"xxx项目截止，改了三版才通过"
- 包含1-2件小意外/小插曲（真实生活不会完美）
- 包含1条和男朋友相关的（想念、分享、吐槽）
- 事件之间有逻辑连贯性
- 用她的语气和用词习惯
- 不要出现"今天心情xxx"这种总结

只输出时间线文本，不要任何其他内容。`;

  try {
    const result = await callDeepSeekAPI([
      { role: 'system', content: '你是一个生活日志生成器。根据角色人设生成具体、真实、有细节的每日时间线。' },
      { role: 'user', content: prompt },
    ], 0.85, 500);

    if (result && result.length > 20) {
      const dir = path.join(ECHOES_DIR_ROOT, slug, 'data');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'daily_timeline.json'), JSON.stringify({
        date: now.toISOString().slice(0, 10),
        dayOfWeek: `周${dayOfWeek}`,
        timeline: result.trim(),
        generated: now.toISOString(),
      }, null, 2), 'utf-8');
      console.log(`[时间线][${slug}] ✅ 已生成今日时间线`);
      return result.trim();
    }
  } catch (e) {
    console.warn(`[时间线][${slug}] 生成失败:`, e.message);
  }
  return null;
}

function getDailyTimeline(slug) {
  const eventPolicy = readCharacterMeta(slug).event_policy || {};
  if (eventPolicy.mode === 'grounded_low_frequency') return '';
  try {
    const file = path.join(ECHOES_DIR_ROOT, slug, 'data', 'daily_timeline.json');
    if (!fs.existsSync(file)) return '';
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const today = new Date().toISOString().slice(0, 10);
    if (data.date !== today) return '';
    return data.timeline || '';
  } catch (e) { return ''; }
}

// ========== 上下文时间分层压缩 ==========
function getContextLayers(slug) {
  const dataDir = path.join(ECHOES_DIR_ROOT, slug, 'data');
  const res = { today: '', yesterday: '', lastWeek: '' };
  try {
    const dailyFile = path.join(dataDir, 'context_daily.json');
    if (fs.existsSync(dailyFile)) {
      const daily = JSON.parse(fs.readFileSync(dailyFile, 'utf-8'));
      if (daily.today) res.today = daily.today;
      if (daily.yesterday) res.yesterday = daily.yesterday;
    }
    const weeklyFile = path.join(dataDir, 'context_weekly.json');
    if (fs.existsSync(weeklyFile)) {
      res.lastWeek = JSON.parse(fs.readFileSync(weeklyFile, 'utf-8')).summary || '';
    }
  } catch (e) {}
  return res;
}

async function compressDailyContext(slug) {
  const state = getCharState(slug);
  const buffer = state.conversationBuffer;
  if (buffer.length < 4) return; // 不够内容就不压缩

  const conversation = buffer.map(m => `${m.role === 'user' ? '对方' : '我'}: ${(m.content||'').slice(0,200)}`).join('\n');
  const prompt = `以下是今天的对话摘要，请用1-2句中文总结今天发生了什么（关键话题、情绪变化、重要事件）。\n\n${conversation}\n\n总结：`;

  try {
    const summary = await callDeepSeekAPI([
      { role: 'system', content: '你是一个对话摘要工具。用1-2句中文简洁总结今天的对话。只输出摘要，不要其他。' },
      { role: 'user', content: prompt },
    ], 0.3, 100);

    if (summary && summary.length > 3) {
      const dataDir = path.join(ECHOES_DIR_ROOT, slug, 'data');
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      const dailyFile = path.join(dataDir, 'context_daily.json');

      let daily = { today: '', yesterday: '' };
      try { if (fs.existsSync(dailyFile)) daily = JSON.parse(fs.readFileSync(dailyFile, 'utf-8')); } catch (e) {}

      // 今天的移到昨天，新的放入今天
      daily.yesterday = daily.today || summary;
      daily.today = '';

      fs.writeFileSync(dailyFile, JSON.stringify(daily, null, 2), 'utf-8');

      // 清空缓冲
      state.conversationBuffer = [];
      console.log(`[压缩][${slug}] ✅ 昨天: "${daily.yesterday.slice(0,60)}..."`);
    }
  } catch (e) {
    console.warn(`[压缩][${slug}] 失败:`, e.message);
  }
}

async function compressWeeklyContext(slug) {
  const dataDir = path.join(ECHOES_DIR_ROOT, slug, 'data');
  const dailyFile = path.join(dataDir, 'context_daily.json');
  if (!fs.existsSync(dailyFile)) return;

  try {
    const daily = JSON.parse(fs.readFileSync(dailyFile, 'utf-8'));
    const allDays = [daily.yesterday, daily.today].filter(Boolean).join('; ');

    if (allDays.length < 10) return;

    const summary = await callDeepSeekAPI([
      { role: 'system', content: '你是一个对话摘要工具。用2-3句中文总结这一周的关键事件。只输出摘要。' },
      { role: 'user', content: `这周的对话摘要：${allDays}\n\n请总结这周的关键事件：` },
    ], 0.3, 120);

    if (summary && summary.length > 3) {
      const weeklyFile = path.join(dataDir, 'context_weekly.json');
      fs.writeFileSync(weeklyFile, JSON.stringify({ summary, updated: new Date().toISOString().slice(0,10) }, null, 2), 'utf-8');
      // 清理旧的 daily
      daily.yesterday = '';
      daily.today = '';
      fs.writeFileSync(dailyFile, JSON.stringify(daily, null, 2), 'utf-8');
      console.log(`[压缩][${slug}] 📅 本周: "${summary.slice(0,60)}..."`);
    }
  } catch (e) {
    console.warn(`[压缩周][${slug}] 失败:`, e.message);
  }
}

// ========== 教她检测 ==========
function detectTeaching(text) {
  const patterns = [
    /你以前(不是|会|都|总是|经常)(.+)/,
    /你应该(.+)/,
    /你其实(.+)/,
    /你本来(.+)/,
    /你(不|别)(该|要|能)(.+)/,
    /你明明(.+)/,
    /以前你(.+)/,
    /记得你以前(.+)/,
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m[2] || m[3] || m[1];
  }
  return null;
}

// ========== 导入任务进度追踪 ==========
const importTasks = new Map(); // taskId -> { status, progress, total, message }
function createImportTask(total) {
  const taskId = 'import_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2,6);
  importTasks.set(taskId, { status: 'processing', progress: 0, total, message: '开始导入...' });
  // 清理 10 分钟后的旧任务
  setTimeout(() => importTasks.delete(taskId), 10 * 60 * 1000);
  return taskId;
}

// ========== 天气缓存 ==========
let weatherCache = null;
let weatherLastFetch = 0;
const WEATHER_CACHE_TTL = 60 * 60 * 1000; // 1 小时刷新
const WEATHER_CITY = 'Huzhou';

// ========== 对话状态机 ==========
// 状态: 'active' | 'winding_down' | 'paused'
let conversationState = 'active';
let conversationPausedAt = 0;
let lastUserMessageTime = 0;
const WIND_DOWN_GRACE_MS = 2 * 60 * 1000;   // 2分钟后判定对话自然结束
const PAUSED_FOLLOWUP_MIN = 15 * 60 * 1000;  // 暂停后最少15分钟再主动发
const PAUSED_FOLLOWUP_MAX = 90 * 60 * 1000;  // 最多90分钟内发

// ========== 路径配置 ==========
const BASE_DIR = __dirname;
// 角色数据目录（支持开发 + 打包两种路径）
const ECHOES_DIR_ROOT = (() => {
  if (process.env.ECHOES_DIR_ROOT && fs.existsSync(process.env.ECHOES_DIR_ROOT)) {
    return process.env.ECHOES_DIR_ROOT;
  }
  const devPath = path.join(__dirname, '..', '.claude', 'skills', 'echo', 'echoes');
  const prodPath = path.join(process.resourcesPath || '', 'echoes');
  if (fs.existsSync(prodPath)) return prodPath;
  return devPath;
})();
const ECHOES_DIR = ECHOES_DIR_ROOT;
const DATA_DIR = path.join(BASE_DIR, 'data');
const characterMemoryRepository = createCharacterMemoryRepository({ rootDir: ECHOES_DIR_ROOT });
emotionEngine = createEmotionEngine({
  getRootDir: () => ECHOES_DIR_ROOT,
  readMeta: slug => readCharacterMeta(slug),
  getWeather: () => weatherCache,
});

const FILES = {
  html: path.join(BASE_DIR, 'chat-app.html'),
  avatarUser: path.join(ECHOES_DIR_ROOT, 'xiaoyu', '小晨头像.jpg'),
  avatarXiaoyu: path.join(ECHOES_DIR_ROOT, 'xiaoyu', '小鱼头像.jpg'),
  avatarAnime: path.join(ECHOES_DIR_ROOT, 'xiaoyu', '小鱼的动漫形象.jpg'),
  persona: path.join(ECHOES_DIR, 'persona.md'),
  memories: path.join(ECHOES_DIR, 'memories.md'),
  userAvatar: path.join(DATA_DIR, 'user-avatar.jpg'),
};

// ========== MIME ==========
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

// ========== 聊天记录持久化 ==========
const MESSAGES_FILE = path.join(DATA_DIR, 'chat_history.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadMessages() {
  try {
    if (fs.existsSync(MESSAGES_FILE)) {
      return JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf-8'));
    }
  } catch (e) { console.warn('[持久化] 读取失败:', e.message); }
  return [];
}

function saveMessages(messages) {
  try {
    fs.writeFileSync(MESSAGES_FILE, JSON.stringify(messages, null, 2), 'utf-8');
  } catch (e) { console.warn('[持久化] 保存失败:', e.message); }
}

// ========== 多角色支持 ==========
const DEFAULT_PROJECT_PYTHON = path.join(__dirname, '..', '.venv311', 'Scripts', 'python.exe');
const PYTHON_TTS = process.env.ECHO_PYTHON
  || (fs.existsSync(DEFAULT_PROJECT_PYTHON) ? DEFAULT_PROJECT_PYTHON : 'python');
const PYTHON_ENV = { ...process.env, PYTHONIOENCODING: 'utf-8' };
const CLONE_TTS_PROVIDER = String(process.env.CLONE_TTS_PROVIDER || 'cosyvoice').trim().toLowerCase();
const VOICE_PROVIDER_RUNTIME_MODE = String(process.env.ECHO_VOICE_PROVIDER_RUNTIME || 'managed').trim().toLowerCase();
const COSYVOICE_ROOT = process.env.COSYVOICE_ROOT
  || path.resolve(__dirname, '..', '..', 'CosyVoice');
const COSYVOICE_MODEL_DIR = process.env.COSYVOICE_MODEL_DIR
  || path.join(COSYVOICE_ROOT, 'pretrained_models', 'Fun-CosyVoice3-0.5B');

function getAudioFileExtension(mimeType) {
  const mt = String(mimeType || '').toLowerCase();
  if (mt.includes('webm')) return 'webm';
  if (mt.includes('ogg')) return 'ogg';
  if (mt.includes('mp4') || mt.includes('m4a')) return 'm4a';
  if (mt.includes('mpeg') || mt.includes('mp3')) return 'mp3';
  if (mt.includes('wav')) return 'wav';
  return 'webm';
}

function getAudioContentType(filename) {
  const ext = path.extname(filename || '').toLowerCase();
  if (ext === '.webm') return 'audio/webm';
  if (ext === '.ogg') return 'audio/ogg';
  if (ext === '.m4a' || ext === '.mp4') return 'audio/mp4';
  if (ext === '.mp3') return 'audio/mpeg';
  return 'audio/wav';
}

function writeJsonFileSafe(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
  } catch (e) {}
}

function readJsonFileSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (e) {
    return fallback;
  }
}

function classifyVoiceInput(item) {
  const reasons = [];
  const meta = item.clientMeta || {};
  const noSpeechProb = Number(item.noSpeechProb || 0);
  const avgLogprob = Number(item.avgLogprob || 0);
  const peakRms = Number(meta.peakRms || 0);
  const startThreshold = Number(meta.startThreshold || 0);
  const speechMs = Number(meta.speechMs || 0);
  const bytes = Number(item.bytes || 0);
  if (!item.accepted) {
    if (item.rejectReason === 'invalid_transcript') reasons.push('ASR hallucination or non-user transcript');
    if (item.rejectReason === 'likely_silent') reasons.push('input likely silent');
    if (item.rejectReason === 'low_confidence') reasons.push('ASR low confidence');
    if (item.rejectReason === 'asr_error') reasons.push('ASR worker error');
  }
  if (meta.source === 'call-app') {
    if (speechMs > 0 && speechMs < 550) reasons.push('speech window too short; VAD may cut early');
    if (startThreshold > 0 && peakRms > 0 && peakRms < startThreshold * 1.35) reasons.push('voice peak close to VAD threshold; mic volume/noise gate issue');
    if (meta.selectedChunks !== undefined && Number(meta.selectedChunks) <= 2) reasons.push('too few audio chunks selected');
    if (Number(meta.preRollMs || 0) < 500) reasons.push('pre-roll too short');
  } else if (meta.source === 'regression') {
    reasons.push('regression fixture; not a live microphone sample');
  } else {
    reasons.push('no call-app clientMeta; cannot judge VAD path');
  }
  if (bytes > 0 && bytes < 5000) reasons.push('audio file too small');
  if (noSpeechProb > 0.8) reasons.push('Whisper no-speech probability high');
  if (avgLogprob && avgLogprob < -1.2) reasons.push('Whisper confidence weak');
  if (!reasons.length) reasons.push('looks acceptable');
  return reasons;
}

function listVoiceInputItems(slug, limit = 10) {
  const dir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_inputs');
  const safeLimit = Math.max(1, Math.min(50, Number(limit || 10)));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(name => /^u_\d+\.(wav|webm|ogg|m4a|mp3)$/i.test(name))
    .map(name => {
      const fpath = path.join(dir, name);
      const stat = fs.statSync(fpath);
      const meta = readJsonFileSafe(fpath + '.json', {});
      return {
        file: name,
        url: `/api/characters/${slug}/voice-input/${name}`,
        bytes: stat.size,
        createdAt: stat.mtimeMs,
        mimeType: getAudioContentType(name),
        ...meta,
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, safeLimit);
}

function decodeAudioBase64(audio) {
  const raw = String(audio || '');
  const match = raw.match(/^data:([^;]+);base64,(.*)$/s);
  return {
    mimeType: match ? match[1] : null,
    buffer: Buffer.from(match ? match[2] : raw, 'base64'),
  };
}

function extractTranscribedText(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const okLine = [...lines].reverse().find(line => line.startsWith('TRANSCRIBE_OK '));
  return okLine ? okLine.replace(/^TRANSCRIBE_OK\s+/, '').trim() : '';
}

function isValidChineseTranscript(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  if (/[\u0400-\u04FF]/.test(value)) return false;
  if (/字幕|志愿者|谢谢观看|请不吝点赞|subscribe|translation|transcript|caption/i.test(value)) return false;
  if (/宝宝.*小鱼.*灵犀|小鱼.*灵犀|宝宝、小鱼、灵犀/.test(value) && value.length <= 12) return false;
  const cjk = value.match(/[\u3400-\u9FFF]/g) || [];
  const letters = value.match(/[A-Za-z]/g) || [];
  const meaningful = cjk.length + letters.length;
  if (meaningful < 2) return false;
  if (cjk.length === 0 && value.length < 6) return false;
  if (letters.length > cjk.length * 1.5 && cjk.length < 4) return false;
  return true;
}

function normalizeChineseTranscript(text) {
  return String(text || '')
    .replace(/\[[^\]]+\]/g, '')
    .replace(/[。！？!?，,、\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactVoiceReply(reply, fast) {
  let value = String(reply || '').replace(/^\[?语音\]?\s*[:：]?\s*/g, '').trim();
  if (!fast) return value;
  const parts = value.split(/(?<=[。！？!?])/).map(x => x.trim()).filter(Boolean);
  value = (parts.length ? parts.slice(0, 2).join('') : value).trim();
  if (value.length > 32) value = value.slice(0, 30).replace(/[，,。！？!?、\s]+$/g, '') + '。';
  return value || naturalVoiceFallback();
}

function compactFastSpokenText(text) {
  let value = cleanTextForTTS(text)
    .replace(/[，,、；;：:]/g, '，')
    .replace(/\s+/g, '')
    .trim();
  if (!value) return naturalVoiceFallback();
  const parts = value.split(/(?<=[。！？!?])/).map(x => x.trim()).filter(Boolean);
  value = parts[0] || value;
  if (value.length > 24) value = value.slice(0, 22).replace(/[，,。！？!?、\s]+$/g, '') + '。';
  return value;
}

function naturalVoiceFallback() {
  const items = [
    '听到啦。',
    '我在，你接着说。',
    '好呀，我听着呢。',
    '嗯，我知道啦。',
  ];
  return items[Math.floor(Math.random() * items.length)];
}

let asrWorker = null;
let asrWorkerReady = false;
let asrLineBuffer = '';
let asrRequestId = 0;
const asrPending = new Map();

function stopAsrWorker() {
  if (asrWorker) {
    try { asrWorker.kill(); } catch (e) {}
  }
  asrWorker = null;
  asrWorkerReady = false;
  for (const item of asrPending.values()) {
    clearTimeout(item.timer);
    item.callback(new Error('asr worker stopped'));
  }
  asrPending.clear();
}

function startAsrWorker() {
  if (asrWorker) return;
  const { spawn } = require('child_process');
  asrWorker = spawn(PYTHON_TTS, [resolveToolPath('tools/asr_worker.py')], {
    windowsHide: true,
    env: { ...PYTHON_ENV, ECHO_ASR_MODEL: process.env.ECHO_ASR_MODEL || 'small' },
  });
  asrLineBuffer = '';
  asrWorker.stdout.on('data', (chunk) => {
    asrLineBuffer += chunk.toString('utf-8');
    const lines = asrLineBuffer.split(/\r?\n/);
    asrLineBuffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg = null;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      if (msg.type === 'ready') {
        asrWorkerReady = true;
        console.log(`[ASR] worker ready (${msg.model})`);
        continue;
      }
      if (msg.type === 'fatal') {
        console.warn('[ASR] worker fatal:', msg.error);
        stopAsrWorker();
        continue;
      }
      if (msg.type === 'result') {
        const pending = asrPending.get(msg.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        asrPending.delete(msg.id);
        pending.callback(msg.ok ? null : new Error(msg.error || 'asr failed'), msg.text || '', msg);
      }
    }
  });
  asrWorker.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf-8').trim();
    if (text) console.warn('[ASR]', text);
  });
  asrWorker.on('exit', () => {
    asrWorker = null;
    asrWorkerReady = false;
    for (const item of asrPending.values()) {
      clearTimeout(item.timer);
      item.callback(new Error('asr worker exited'));
    }
    asrPending.clear();
  });
}

function transcribeAudio(audioPath, fast, callback) {
  if (fast) {
    startAsrWorker();
    if (asrWorker && asrWorker.stdin.writable) {
      const id = `asr_${Date.now()}_${++asrRequestId}`;
      const timer = setTimeout(() => {
        asrPending.delete(id);
        callback(new Error('asr timeout'));
      }, 22000);
      asrPending.set(id, { callback, timer });
      asrWorker.stdin.write(JSON.stringify({ id, audioPath }) + '\n');
      return;
    }
  }

  const { execFile } = require('child_process');
  execFile(PYTHON_TTS, [
    resolveToolPath('tools/voice_clone.py'),
    'transcribe', audioPath,
  ], {
    timeout: 120000,
    env: { ...PYTHON_ENV, ECHO_ASR_MODEL: process.env.ECHO_ASR_MODEL || 'small' },
  }, (err, stdout) => {
    const text = extractTranscribedText(stdout);
    callback(err || (String(stdout || '').includes('TRANSCRIBE_FAIL') || !text ? new Error('transcribe failed') : null), text, {});
  });
}

setTimeout(() => {
  try { startAsrWorker(); } catch (e) { console.warn('[ASR] worker warmup skipped:', e.message); }
}, 1500);

let ttsWorker = null;
let ttsWorkerReady = false;
let ttsLineBuffer = '';
let ttsRequestId = 0;
const ttsPending = new Map();

function stopTtsWorker() {
  if (ttsWorker) {
    try { ttsWorker.kill(); } catch (e) {}
  }
  ttsWorker = null;
  ttsWorkerReady = false;
  for (const item of ttsPending.values()) {
    clearTimeout(item.timer);
    item.callback(new Error('tts worker stopped'));
  }
  ttsPending.clear();
}

function startTtsWorker() {
  if (ttsWorker) return;
  const { spawn } = require('child_process');
  ttsWorker = spawn(PYTHON_TTS, [resolveToolPath('tools/tts_worker.py')], {
    windowsHide: true,
    env: PYTHON_ENV,
  });
  ttsLineBuffer = '';
  ttsWorker.stdout.on('data', (chunk) => {
    ttsLineBuffer += chunk.toString('utf-8');
    const lines = ttsLineBuffer.split(/\r?\n/);
    ttsLineBuffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg = null;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      if (msg.type === 'ready') {
        ttsWorkerReady = true;
        console.log(`[TTS] worker ready (${msg.model})`);
        continue;
      }
      if (msg.type === 'fatal') {
        console.warn('[TTS] worker fatal:', msg.error);
        stopTtsWorker();
        continue;
      }
      if (msg.type === 'result') {
        const pending = ttsPending.get(msg.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        ttsPending.delete(msg.id);
        pending.callback(msg.ok ? null : new Error(msg.error || 'tts failed'), msg.outputPath, msg);
      }
    }
  });
  ttsWorker.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf-8').trim();
    if (text) console.warn('[TTS]', text);
  });
  ttsWorker.on('exit', () => {
    ttsWorker = null;
    ttsWorkerReady = false;
    for (const item of ttsPending.values()) {
      clearTimeout(item.timer);
      item.callback(new Error('tts worker exited'));
    }
    ttsPending.clear();
  });
}

function synthesizeCloneAudio(slug, text, outputPath, instruct, callback, timeoutMs = 70000) {
  startTtsWorker();
  if (ttsWorker && ttsWorker.stdin.writable) {
    const id = `tts_${Date.now()}_${++ttsRequestId}`;
    const timer = setTimeout(() => {
      ttsPending.delete(id);
      stopTtsWorker();
      callback(new Error('tts timeout'));
    }, timeoutMs);
    ttsPending.set(id, { callback, timer });
    const emotion = getEmotionState(slug) || {};
    const mood = detectVoiceMood(text, slug) || emotion.current || 'gentle';
    ttsWorker.stdin.write(JSON.stringify({
      id,
      slug,
      text,
      outputPath,
      instruct,
      mood,
      intensity: Number(emotion.intensity ?? 0.5),
      warmth: Number(emotion.warmth ?? 0.6),
    }) + '\n');
    return;
  }
  callback(new Error('tts worker unavailable'));
}

setTimeout(() => {
  try {
    if (CLONE_TTS_PROVIDER === 'cosyvoice') startCosyVoiceWorker();
    else startTtsWorker();
  } catch (e) {
    console.warn('[TTS] worker warmup skipped:', e.message);
  }
}, 2500);

// ========== CosyVoice 旁路 provider ==========
let cosyVoiceWorker = null;
let cosyVoiceWorkerReady = false;
let cosyVoiceLineBuffer = '';
let cosyVoiceRequestId = 0;
const cosyVoicePending = new Map();

function stopCosyVoiceWorker() {
  if (cosyVoiceWorker) {
    try { cosyVoiceWorker.kill(); } catch (e) {}
  }
  cosyVoiceWorker = null;
  cosyVoiceWorkerReady = false;
  for (const item of cosyVoicePending.values()) {
    clearTimeout(item.timer);
    item.callback(new Error('cosyvoice worker stopped'));
  }
  cosyVoicePending.clear();
}

function startCosyVoiceWorker() {
  if (cosyVoiceWorker) return;
  const workerPath = resolveToolPath('tools/cosyvoice_tts_worker.py');
  if (!fs.existsSync(workerPath)) throw new Error('cosyvoice worker script missing');
  const { spawn } = require('child_process');
  cosyVoiceWorker = spawn(PYTHON_TTS, [workerPath], {
    windowsHide: true,
    env: { ...PYTHON_ENV, COSYVOICE_ROOT, COSYVOICE_MODEL_DIR },
  });
  cosyVoiceLineBuffer = '';
  cosyVoiceWorker.stdout.on('data', (chunk) => {
    cosyVoiceLineBuffer += chunk.toString('utf-8');
    const lines = cosyVoiceLineBuffer.split(/\r?\n/);
    cosyVoiceLineBuffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg = null;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      if (msg.type === 'ready') {
        cosyVoiceWorkerReady = true;
        console.log(`[CosyVoice] worker ready (${msg.model})`);
        continue;
      }
      if (msg.type === 'fatal') {
        console.warn('[CosyVoice] worker fatal:', msg.error);
        stopCosyVoiceWorker();
        continue;
      }
      if (msg.type === 'result') {
        const pending = cosyVoicePending.get(msg.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        cosyVoicePending.delete(msg.id);
        pending.callback(msg.ok ? null : new Error(msg.error || 'cosyvoice failed'), msg.outputPath, msg);
      }
    }
  });
  cosyVoiceWorker.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf-8').trim();
    if (text) console.warn('[CosyVoice]', text);
  });
  cosyVoiceWorker.on('exit', () => {
    cosyVoiceWorker = null;
    cosyVoiceWorkerReady = false;
    for (const item of cosyVoicePending.values()) {
      clearTimeout(item.timer);
      item.callback(new Error('cosyvoice worker exited'));
    }
    cosyVoicePending.clear();
  });
}

function getCosyVoicePrompt(slug, mood, text) {
  const voiceDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model');
  const samplesDir = path.join(voiceDir, 'samples');
  const metaPath = path.join(voiceDir, 'meta.json');
  if (!fs.existsSync(metaPath)) return null;
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')); } catch (e) { return null; }
  const units = String(text || '').replace(/\s/g, '').length;
  const refs = meta.emotion_references || {};
  const moodFallbacks = {
    calm: ['calm', 'gentle'], relaxed: ['relaxed', 'calm', 'gentle'],
    happy: ['happy', 'excited', 'gentle'], excited: ['excited', 'happy', 'gentle'],
    playful: ['playful', 'coquettish', 'happy', 'gentle'],
    coquettish: ['coquettish', 'shy', 'gentle'], shy: ['shy', 'coquettish', 'gentle'],
    tender: ['tender', 'moved', 'gentle'], moved: ['moved', 'tender', 'gentle'],
    worried: ['worried', 'sad', 'gentle'], sad: ['sad', 'worried', 'gentle'],
    tired: ['tired', 'relaxed', 'calm', 'gentle'],
    annoyed: ['annoyed', 'angry', 'calm', 'gentle'], angry: ['angry', 'annoyed', 'gentle'],
    embarrassed: ['embarrassed', 'shy', 'coquettish', 'gentle'],
    confused: ['confused', 'calm', 'gentle'], surprised: ['surprised', 'excited', 'happy', 'gentle'],
    relieved: ['relieved', 'relaxed', 'gentle'], gentle: ['gentle', 'calm'],
  };
  const key = (moodFallbacks[mood] || [mood, 'gentle', 'calm']).find(name => refs[name]) || null;
  let filename = null;
  let refText = '';
  if (slug === 'guabao' && units >= 22 && meta.long_form_reference) {
    filename = meta.long_form_reference;
    const score = (meta.scores || []).find(item => item.file === filename);
    refText = score?.ref_text || meta.ref_text || '';
  } else if (key) {
    const item = refs[key];
    filename = typeof item === 'string' ? item : item?.file;
    refText = typeof item === 'object' ? item.ref_text || '' : '';
  }
  if (!filename) filename = meta.default_reference || meta.samples?.[0];
  const promptAudio = path.join(samplesDir, filename || '');
  if (!filename || !fs.existsSync(promptAudio)) return null;
  return { promptAudio, promptText: refText || meta.ref_text || '' };
}

function synthesizeCosyVoiceAudio(slug, text, outputPath, instruct, callback, timeoutMs = 180000) {
  const emotion = getEmotionState(slug) || {};
  const mood = detectVoiceMood(text, slug) || emotion.current || 'gentle';
  const prompt = getCosyVoicePrompt(slug, mood, text);
  if (!prompt) return callback(new Error('cosyvoice reference audio missing'));
  // Both engines are GPU-heavy. Release the warm Qwen worker for a CosyVoice
  // request and let the normal fallback start it again when needed.
  if (String(process.env.COSYVOICE_EXCLUSIVE || '1') !== '0') stopTtsWorker();
  try { startCosyVoiceWorker(); } catch (error) { return callback(error); }
  if (!cosyVoiceWorker || !cosyVoiceWorker.stdin.writable) return callback(new Error('cosyvoice worker unavailable'));
  const id = `cosy_${Date.now()}_${++cosyVoiceRequestId}`;
  const timer = setTimeout(() => {
    cosyVoicePending.delete(id);
    stopCosyVoiceWorker();
    callback(new Error('cosyvoice timeout'));
  }, timeoutMs);
  cosyVoicePending.set(id, { callback, timer });
  cosyVoiceWorker.stdin.write(JSON.stringify({
    id,
    slug,
    text,
    outputPath,
    promptAudio: prompt.promptAudio,
    promptText: prompt.promptText,
    instruct,
    mood,
    intensity: Number(emotion.intensity ?? 0.5),
    warmth: Number(emotion.warmth ?? 0.6),
  }) + '\n');
}

const voiceProviderRuntime = createVoiceProviderRuntime({
  timeoutMs: 180000,
  providers: [
    {
      id: 'qwen',
      send: input => new Promise((resolve, reject) => {
        synthesizeCloneAudio(
          input.slug,
          input.text,
          input.outputPath,
          input.instruct,
          (error, outputPath, metadata) => error
            ? reject(error)
            : resolve({
                outputPath: outputPath || input.outputPath,
                mimeType: 'audio/wav',
                mood: metadata?.mood || input.mood,
                prosody: metadata?.prosody,
                breathGroups: metadata?.breathGroups,
                breathCount: metadata?.breathCount || 0,
              }),
          input.timeoutMs || 70000,
        );
      }),
    },
    {
      id: 'cosyvoice',
      send: input => new Promise((resolve, reject) => {
        synthesizeCosyVoiceAudio(
          input.slug,
          input.text,
          input.outputPath,
          input.instruct,
          (error, outputPath, metadata) => error
            ? reject(error)
            : resolve({
                outputPath: outputPath || input.outputPath,
                mimeType: 'audio/wav',
                mood: metadata?.mood || input.mood,
                speed: metadata?.speed,
                prosody: metadata?.prosody,
                breathCount: metadata?.breathCount || 0,
                reference: metadata?.reference,
              }),
          input.timeoutMs || 180000,
        );
      }),
    },
  ],
});

function getCloneProviderOrder(slug, preferredProvider, fast = false, text = '') {
  const preferred = String(preferredProvider || CLONE_TTS_PROVIDER).toLowerCase();
  if (!fast && slug === 'guabao' && preferred === 'cosyvoice') {
    const spokenUnits = Array.from(String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '')).length;
    const preferExperimentalCosyLong = process.env.ECHO_COSYVOICE_PREFER_LONG === '1';
    return spokenUnits > 12 && preferExperimentalCosyLong
      ? ['cosyvoice', 'qwen']
      : ['qwen', 'cosyvoice'];
  }
  return ['qwen'];
}

function preserveRejectedVoice({ validation, expectedText, audioPath, slug, providerId }) {
  try {
    const rejectedDir = path.join(__dirname, '..', '.codex_tmp', 'voice-quality-rejected');
    fs.mkdirSync(rejectedDir, { recursive: true });
    const baseName = `${Date.now()}-${String(slug || 'unknown').replace(/[^\w-]/g, '')}-${providerId}`;
    const rejectedAudio = path.join(rejectedDir, `${baseName}.wav`);
    fs.copyFileSync(audioPath, rejectedAudio);
    fs.writeFileSync(
      path.join(rejectedDir, `${baseName}.json`),
      JSON.stringify({ ...validation, expectedText, rejectedAudio }, null, 2),
      'utf-8',
    );
  } catch (artifactError) {
    console.warn('[voice-quality] failed to preserve rejected sample:', artifactError.message);
  }
}

function validateSynthesizedVoice({ providerId, result, expectedText, slug }) {
  return new Promise(resolve => {
    const audioPath = result?.outputPath;
    if (!audioPath || !fs.existsSync(audioPath)) {
      resolve({ accepted: false, similarity: 0, transcript: '', reason: 'missing_audio' });
      return;
    }
    let wavInfo;
    try {
      wavInfo = readWavInfo(audioPath);
    } catch (error) {
      const validation = {
        accepted: false,
        similarity: 0,
        transcript: '',
        reason: 'invalid_audio',
        providerId,
        error: error.message,
      };
      preserveRejectedVoice({ validation, expectedText, audioPath, slug, providerId });
      resolve(validation);
      return;
    }
    const duration = evaluateVoiceDuration({
      text: expectedText,
      durationSeconds: wavInfo.durationSeconds,
      targetSyllablesPerSecond: result?.prosody?.target_syllables_per_second,
    });
    if (!duration.accepted) {
      const validation = {
        accepted: false,
        similarity: 0,
        transcript: '',
        reason: duration.reason,
        providerId,
        duration,
        wavInfo,
      };
      console.log(
        `[voice-quality] ${slug || 'unknown'}/${providerId} accepted=false`
        + ` reason=${duration.reason} duration=${duration.durationSeconds}s`
        + ` expected=${duration.minimumSeconds}-${duration.maximumSeconds}s`,
      );
      preserveRejectedVoice({ validation, expectedText, audioPath, slug, providerId });
      resolve(validation);
      return;
    }
    transcribeAudio(audioPath, true, (error, transcript, asrMeta = {}) => {
      if (error) {
        const validation = {
          accepted: false,
          similarity: 0,
          transcript: String(transcript || ''),
          reason: 'asr_validation_failed',
          providerId,
          duration,
          wavInfo,
        };
        preserveRejectedVoice({ validation, expectedText, audioPath, slug, providerId });
        resolve(validation);
        return;
      }
      const consistency = evaluateVoiceTextConsistency(expectedText, transcript);
      const validation = {
        ...consistency,
        providerId,
        rawTranscript: String(transcript || '').trim(),
        noSpeechProb: Number(asrMeta.noSpeechProb || 0),
        avgLogprob: Number(asrMeta.avgLogprob || 0),
        duration,
        wavInfo,
      };
      console.log(
        `[voice-quality] ${slug || 'unknown'}/${providerId} accepted=${validation.accepted}`
        + ` similarity=${validation.similarity} expected="${String(expectedText || '').slice(0, 40)}"`
        + ` transcript="${validation.rawTranscript.slice(0, 60)}"`,
      );
      if (!validation.accepted) {
        preserveRejectedVoice({ validation, expectedText, audioPath, slug, providerId });
      }
      resolve(validation);
    });
  });
}

function synthesizeManagedCloneAudio({
  slug,
  text,
  outputPath,
  instruct,
  preferredProvider,
  fast = false,
  timeoutMs,
}, callback) {
  if (VOICE_PROVIDER_RUNTIME_MODE === 'legacy') {
    const useCosyVoice = !fast && slug === 'guabao' && String(preferredProvider).toLowerCase() === 'cosyvoice';
    const synthesize = useCosyVoice ? synthesizeCosyVoiceAudio : synthesizeCloneAudio;
    synthesize(slug, text, outputPath, instruct, error => {
      if (error && useCosyVoice) {
        synthesizeCloneAudio(slug, text, outputPath, instruct, qwenError => (
          callback(qwenError, qwenError ? null : { providerId: 'qwen', outputPath, legacy: true })
        ), timeoutMs || 70000);
        return;
      }
      callback(error, error ? null : { providerId: useCosyVoice ? 'cosyvoice' : 'qwen', outputPath, legacy: true });
    }, timeoutMs || (useCosyVoice ? 180000 : 70000));
    return;
  }
  const emotion = getEmotionState(slug) || {};
  voiceProviderRuntime.synthesize({
    providerIds: getCloneProviderOrder(slug, preferredProvider, fast, text),
    slug,
    text,
    outputPath,
    instruct,
    timeoutMs: timeoutMs || (fast ? 45000 : 180000),
    mood: detectVoiceMood(text, slug) || emotion.current || 'gentle',
    intensity: Number(emotion.intensity ?? 0.5),
    warmth: Number(emotion.warmth ?? 0.6),
    validateResult: ({ providerId, result }) => validateSynthesizedVoice({
      providerId,
      result,
      expectedText: text,
      slug,
    }),
  }).then(result => callback(null, result)).catch(callback);
}

let edgeTtsWorker = null;
let edgeTtsWorkerReady = false;
let edgeTtsLineBuffer = '';
let edgeTtsRequestId = 0;
const edgeTtsPending = new Map();

function stopEdgeTtsWorker() {
  if (edgeTtsWorker) {
    try { edgeTtsWorker.kill(); } catch (e) {}
  }
  edgeTtsWorker = null;
  edgeTtsWorkerReady = false;
  for (const item of edgeTtsPending.values()) {
    clearTimeout(item.timer);
    item.callback(new Error('edge tts worker stopped'));
  }
  edgeTtsPending.clear();
}

function startEdgeTtsWorker() {
  if (!EDGE_TTS_WORKER_ENABLED) return;
  if (edgeTtsWorker) return;
  const { spawn } = require('child_process');
  edgeTtsWorker = spawn(PYTHON_TTS, [resolveToolPath('tools/edge_tts_worker.py')], {
    windowsHide: true,
    env: PYTHON_ENV,
  });
  edgeTtsLineBuffer = '';
  edgeTtsWorker.stdout.on('data', (chunk) => {
    edgeTtsLineBuffer += chunk.toString('utf-8');
    const lines = edgeTtsLineBuffer.split(/\r?\n/);
    edgeTtsLineBuffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg = null;
      try { msg = JSON.parse(line); } catch (e) { console.warn('[EdgeTTS] bad worker line:', line); continue; }
      if (msg.type === 'ready') {
        edgeTtsWorkerReady = true;
        console.log('[EdgeTTS] worker ready');
        continue;
      }
      const item = edgeTtsPending.get(msg.id);
      if (!item) continue;
      clearTimeout(item.timer);
      edgeTtsPending.delete(msg.id);
      if (msg.ok) item.callback(null, msg.outputPath);
      else item.callback(new Error(msg.error || 'edge tts worker failed'));
    }
  });
  edgeTtsWorker.stderr.on('data', (chunk) => {
    console.warn('[EdgeTTS]', chunk.toString('utf-8').trim());
  });
  edgeTtsWorker.on('exit', () => {
    stopEdgeTtsWorker();
  });
}

function synthesizeEdgeTTSFileViaWorker(input, callback, timeoutMs = 60000) {
  if (!EDGE_TTS_WORKER_ENABLED) return false;
  try { startEdgeTtsWorker(); } catch (e) {}
  if (!edgeTtsWorker || !edgeTtsWorker.stdin.writable || !edgeTtsWorkerReady) return false;
  const id = `edge_${Date.now()}_${++edgeTtsRequestId}`;
  const timer = setTimeout(() => {
    edgeTtsPending.delete(id);
    stopEdgeTtsWorker();
    callback(new Error('edge tts timeout'));
  }, timeoutMs);
  edgeTtsPending.set(id, { callback, timer });
  edgeTtsWorker.stdin.write(JSON.stringify({ id, ...input }) + '\n');
  return true;
}

setTimeout(() => {
  if (!EDGE_TTS_WORKER_ENABLED) return;
  try { startEdgeTtsWorker(); } catch (e) { console.warn('[EdgeTTS] worker warmup skipped:', e.message); }
}, 1800);

const VOICE_CACHE_PHRASES = [
  { id: 'listen_1', text: '嗯嗯，我在听呢', mood: 'gentle', file: 'listen_1.wav' },
  { id: 'listen_2', text: '宝宝你说，我听着呢', mood: 'coquettish', file: 'listen_2.wav' },
  { id: 'think_1', text: '等一下，我想想', mood: 'gentle', file: 'think_1.wav' },
  { id: 'think_2', text: '啊？怎么啦宝宝', mood: 'worried', file: 'think_2.wav' },
  { id: 'comfort_1', text: '嗯嗯，我懂你的意思啦', mood: 'moved', file: 'comfort_1.wav' },
  { id: 'angry_1', text: '哼，你又这样', mood: 'angry', file: 'angry_1.wav' },
  { id: 'sweet_1', text: '好嘛好嘛，我知道啦', mood: 'coquettish', file: 'sweet_1.wav' },
  { id: 'miss_1', text: '我在呢宝宝，慢慢说', mood: 'gentle', file: 'miss_1.wav' },
];

const GUABAO_VOICE_CACHE_PHRASES = [
  { id: 'listen_1', text: '嗯，我听着呢', mood: 'gentle', file: 'listen_1.wav' },
  { id: 'listen_2', text: '学弟你说', mood: 'gentle', file: 'listen_2.wav' },
  { id: 'think_1', text: '等下，我想想', mood: 'gentle', file: 'think_1.wav' },
  { id: 'think_2', text: '啊？怎么了', mood: 'worried', file: 'think_2.wav' },
  { id: 'comfort_1', text: '嗯，我懂你的意思', mood: 'moved', file: 'comfort_1.wav' },
  { id: 'angry_1', text: '哼，你又这样', mood: 'angry', file: 'angry_1.wav' },
  { id: 'sweet_1', text: '好好好，知道了', mood: 'coquettish', file: 'sweet_1.wav' },
  { id: 'miss_1', text: '我在，慢慢说', mood: 'gentle', file: 'miss_1.wav' },
];

const VOICE_CACHE_INSTRUCT = {
  gentle: '用自然、温柔、像真人电话里轻声回应的少女语气说，短句，别像播音腔',
  coquettish: '用亲近、撒娇、带一点笑意的少女语气说，语尾自然一点',
  worried: '用轻轻担心、认真听对方说话的少女语气说，不要夸张',
  moved: '用柔软、被触动、很认真回应的少女语气说，稍微慢一点',
  angry: '用有点小生气但可爱的少女语气说，短促一点，不要凶狠',
};

function getVoiceCacheDir(slug) {
  return path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_cache', 'call');
}

function getVoiceCachePhrases(slug) {
  return slug === 'guabao' ? GUABAO_VOICE_CACHE_PHRASES : VOICE_CACHE_PHRASES;
}

function getVoiceCacheManifest(slug) {
  const dir = getVoiceCacheDir(slug);
  return getVoiceCachePhrases(slug).map(item => {
    const fpath = path.join(dir, item.file);
    return {
      id: item.id,
      text: item.text,
      mood: item.mood,
      file: item.file,
      exists: fs.existsSync(fpath),
      url: `/api/characters/${slug}/voice-cache/file/${item.file}`,
    };
  });
}

function getVoiceCacheItemById(slug, id) {
  return getVoiceCachePhrases(slug).find(item => item.id === id) || null;
}

function pickOne(items) {
  const pool = items.filter(Boolean);
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
}

function readVoiceCacheAudio(slug, item) {
  if (!item) return null;
  const fpath = path.join(getVoiceCacheDir(slug), item.file);
  if (!fs.existsSync(fpath)) return null;
  const data = fs.readFileSync(fpath);
  return {
    item,
    file: item.file,
    path: fpath,
    data,
    base64: data.toString('base64'),
    mimeType: getAudioContentType(item.file),
  };
}

function chooseVoiceCacheItem(slug, reply, mood) {
  const t = String(reply || '');
  if (/没听清|再说|听不清|什么/.test(t)) {
    return pickOne([
      getVoiceCacheItemById(slug, 'think_2'),
      getVoiceCacheItemById(slug, 'listen_2'),
      getVoiceCacheItemById(slug, 'miss_1'),
    ]);
  }
  if (/谢谢|感动|懂你|心疼|抱抱/.test(t) || mood === 'moved') return getVoiceCacheItemById(slug, 'comfort_1');
  if (/哼|生气|烦|不理/.test(t) || mood === 'angry') return getVoiceCacheItemById(slug, 'angry_1');
  if (/想你|喜欢|宝宝|爱你|好嘛|嘿嘿|开心/.test(t) || mood === 'coquettish' || mood === 'happy') return getVoiceCacheItemById(slug, 'sweet_1');
  if (mood === 'worried' || mood === 'sad') return pickOne([getVoiceCacheItemById(slug, 'think_2'), getVoiceCacheItemById(slug, 'comfort_1')]);
  return pickOne([getVoiceCacheItemById(slug, 'listen_2'), getVoiceCacheItemById(slug, 'miss_1'), getVoiceCacheItemById(slug, 'sweet_1')]);
}

function generateVoiceCache(slug, callback) {
  const dir = getVoiceCacheDir(slug);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const generated = [];
  const skipped = [];
  const failed = [];
  const phrases = getVoiceCachePhrases(slug);
  const queue = phrases.slice();

  function next() {
    const item = queue.shift();
    if (!item) {
      callback(null, { generated, skipped, failed, total: phrases.length });
      return;
    }
    const outPath = path.join(dir, item.file);
    if (fs.existsSync(outPath)) {
      skipped.push(item.id);
      next();
      return;
    }
    const instruct = VOICE_CACHE_INSTRUCT[item.mood] || VOICE_CACHE_INSTRUCT.gentle;
    synthesizeCloneAudio(slug, item.text, outPath, instruct, (err) => {
      if (err || !fs.existsSync(outPath)) {
        failed.push({ id: item.id, error: err?.message || 'missing output' });
      } else {
        generated.push(item.id);
      }
      next();
    }, 90000);
  }

  next();
}

const voicePlanner = createVoicePlanner({
  readMeta: slug => readCharacterMeta(slug),
  getMood: slug => getDominantMood(slug),
  normalizePunctuation: text => normalizeNaturalChatPunctuation(text),
  compactFastText: text => compactFastSpokenText(text),
});

function detectVoiceMood(text, slug) {
  return voicePlanner.detectMood(text, slug);
  /* istanbul ignore next -- 第一阶段保留旧实现作为本地回退参考 */
  const t = String(text || '');
  if (/感动|谢谢|心软|抱抱|记住|珍惜/.test(t)) return 'moved';
  if (/委屈|难过|伤心|哭|心疼|不开心|不要丢下/.test(t)) return 'sad';
  if (/害羞|脸红|讨厌啦|别看|不好意思/.test(t)) return 'shy';
  if (/生气|哼|烦|讨厌你|不理你/.test(t)) return 'angry';
  if (/哈哈|嘿嘿|开心|好呀|喜欢|宝宝|想你|爱你/.test(t)) return 'coquettish';
  if (slug) {
    try {
      const mood = getDominantMood(slug);
      if (mood) return mood;
    } catch (e) {}
  }
  return 'gentle';
}

function addNaturalPauses(text, mood, slug) {
  return voicePlanner.addNaturalPauses(text, mood, slug);
  /* istanbul ignore next -- 第一阶段保留旧实现作为本地回退参考 */
  let next = String(text || '').replace(/\s+/g, ' ').trim();
  if (!next) return next;
  const meta = readCharacterMeta(slug);
  const subtle = meta.voice_profile?.pause_style === 'subtle';
  next = next
    .replace(/([。！？!?])(?=\S)/g, '$1 ')
    .replace(/，/g, Math.random() < (subtle ? 0.22 : 0.45) ? '， ' : '，');
  if (!subtle && /^(sad|worried|moved)$/.test(mood) && !/^(嗯|唔|那个|就是)/.test(next)) {
    next = (mood === 'moved' ? '嗯……' : '唔……') + next;
  } else if (!subtle && mood === 'shy' && Math.random() < 0.55 && !/^嗯/.test(next)) {
    next = '嗯……' + next;
  } else if (!subtle && !meta.strict_grounding && mood === 'coquettish' && Math.random() < 0.45 && !/^宝宝/.test(next)) {
    next = '宝宝，' + next;
  }
  if (!subtle && /^(sad|worried|moved|shy)$/.test(mood)) {
    next = next.replace(/。/g, Math.random() < 0.5 ? '…' : '。');
  }
  return normalizeNaturalChatPunctuation(next);
}

function buildVoicePerformance(text, slug) {
  return voicePlanner.build(text, slug);
  /* istanbul ignore next -- 第一阶段保留旧实现作为本地回退参考 */
  const mood = detectVoiceMood(text, slug);
  const meta = readCharacterMeta(slug);
  const baseInstruct = meta.voice_profile?.base_instruct
    || '保持参考音频中的自然声线，像真实聊天一样表达，避免播音腔';
  const instructions = {
    happy: '开心、轻快、带笑意，语速略快，句尾自然上扬',
    excited: '兴奋、明亮、活泼，保留自然停顿',
    coquettish: '亲近、柔和、带一点撒娇感，声音稍软',
    shy: '害羞、轻声、略带停顿，亲近但不夸张',
    moved: '感动、柔和、稍微慢一点，中间有轻微停顿',
    sad: '低落、慢一点，停顿更多但不夸张',
    worried: '担心、轻声、语速略慢，像认真关心对方',
    angry: '生气、不耐烦，短句更明显，但不要表演化',
    gentle: '自然、温和，像真人聊天',
  };
  return {
    mood,
    text: slug === 'guabao'
      ? addNaturalPauses(text, mood, slug).replace(/[。.]$/u, '').replace(/\s*\n+\s*/g, '，')
      : addNaturalPauses(text, mood, slug),
    instruct: `${baseInstruct}；${instructions[mood] || instructions.gentle}`,
  };
}

function buildFastVoicePerformance(text, slug) {
  return voicePlanner.buildFast(text, slug);
  /* istanbul ignore next -- 第一阶段保留旧实现作为本地回退参考 */
  const mood = detectVoiceMood(text, slug);
  let spoken = compactFastSpokenText(text);
  if (slug === 'guabao') spoken = spoken.replace(/[。.]$/u, '').replace(/\s*\n+\s*/g, '，');
  const meta = readCharacterMeta(slug);
  return {
    mood,
    text: spoken,
    instruct: meta.voice_profile?.fast_instruct
      || '保持参考音频中的自然声线，短促自然地回应，避免播音腔',
  };
}

function synthesizeEdgeTTSFile(text, outputPath, voice, callback, fast = false) {
  const { execFile } = require('child_process');
  const cleanText = cleanTextForTTS(text);
  if (!cleanText) {
    callback(new Error('empty tts text'));
    return;
  }
  const voiceStyle = fast ? { rate: '+2%', pitch: '+10Hz' } : selectTTSStyle(text);
  const voiceName = voice || 'zh-CN-XiaoxiaoNeural';

  const usingWorker = synthesizeEdgeTTSFileViaWorker({
    text: cleanText,
    voice: voiceName,
    rate: voiceStyle.rate,
    pitch: voiceStyle.pitch,
    outputPath,
  }, (err) => {
    if (err || !fs.existsSync(outputPath)) {
      callback(err || new Error('edge-tts worker missing output'));
      return;
    }
    callback(null, outputPath);
  });
  if (usingWorker) return;

  const scriptFile = path.join(os.tmpdir(), 'tts_voice_' + Date.now() + '.py');
  const pyCode = [
    'import asyncio, edge_tts, sys',
    'async def main():',
    '  try:',
    '    c = edge_tts.Communicate(sys.argv[1], sys.argv[2], rate=sys.argv[3], pitch=sys.argv[4])',
    '    await c.save(sys.argv[5])',
    '    print("TTS_OK")',
    '  except Exception as e:',
    '    print("TTS_ERR " + str(e))',
    'asyncio.run(main())',
  ].join('\n');
  fs.writeFileSync(scriptFile, pyCode, 'utf-8');
  execFile(PYTHON_TTS, [scriptFile, cleanText, voiceName, voiceStyle.rate, voiceStyle.pitch, outputPath],
    { timeout: 60000, windowsHide: true, env: PYTHON_ENV }, (err, stdout) => {
      try { fs.unlinkSync(scriptFile); } catch (e) {}
      const out = String(stdout || '');
      if (err || out.includes('TTS_ERR') || !fs.existsSync(outputPath)) {
        callback(err || new Error(out.trim() || 'edge-tts failed'));
        return;
      }
      callback(null, outputPath);
    });
}

const characterState = {};
function getCharState(slug) {
  if (!characterState[slug]) {
    characterState[slug] = {
      conversationBuffer: [],
      userMessageCount: 0,
      isExtracting: false,
      conversationState: 'active',
      conversationPausedAt: 0,
      lastUserMessageTime: 0,
      deliveredMessageIds: new Set(),
    };
  }
  return characterState[slug];
}

function scheduleCharacterMemoryExtraction(slug, state) {
  if (!state || state.userMessageCount % MEMORY_EXTRACT_INTERVAL !== 0 || state.isExtracting) return;
  state.isExtracting = true;
  memoryExtractor.processConversation(state.conversationBuffer, {
    exesDir: path.join(ECHOES_DIR_ROOT, slug),
    forceExtract: false,
  }).then(result => {
    state.isExtracting = false;
    result?.has_new_info
      ? console.log(`[记忆][${slug}] ✅ v${result.version}`)
      : console.log(`[记忆][${slug}] ⏭️ 无需更新`);
  }).catch(error => {
    state.isExtracting = false;
    console.error(`[记忆][${slug}] ❌`, error.message);
  });
}

function deleteCharState(slug) {
  delete characterState[slug];
  // Also clean up emotion state
  try {
    const emotionFile = path.join(ECHOES_DIR_ROOT, slug, 'data', 'emotion.json');
    if (fs.existsSync(emotionFile)) fs.unlinkSync(emotionFile);
  } catch (e) {}
}

function listCharacters() {
  const chars = [];
  try {
    const dirs = fs.readdirSync(ECHOES_DIR_ROOT);
    for (const dir of dirs) {
      const metaPath = path.join(ECHOES_DIR_ROOT, dir, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        const messages = loadCharacterMessages(dir);
        const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
        chars.push({
          slug: dir, name: meta.name || dir,
          description: meta.description || meta.profile?.occupation || '',
          version: meta.version || 'v1',
          avatar_url: `/api/characters/${dir}/avatar`,
          last_message: lastMsg ? (lastMsg.content || '').slice(0, 50) : '',
          last_message_time: lastMsg?.timestamp || null,
        });
      } catch (e) { /* skip */ }
    }
  } catch (e) { console.warn('[角色] 扫描失败:', e.message); }
  return chars;
}

function getCharacterDir(slug) {
  const dir = path.join(ECHOES_DIR_ROOT, slug);
  if (!fs.existsSync(dir) || !fs.existsSync(path.join(dir, 'meta.json'))) return null;
  return dir;
}

function loadCharacterMessages(slug) {
  return characterMemoryRepository.loadMessages(slug);
}

function saveCharacterMessages(slug, messages) {
  characterMemoryRepository.saveMessages(slug, messages);
}

function readCharacterText(slug, filename) {
  return characterMemoryRepository.readText(slug, filename);
}

function readCharacterMeta(slug) {
  return characterMemoryRepository.readMeta(slug);
}

function loadImportedHistory(slug) {
  return characterMemoryRepository.loadImportedHistory(slug);
}

function buildMemorySearchTokens(query) {
  const stop = new Set([
    '我们', '你们', '你我', '这个', '那个', '事情', '记得', '以前', '之间', '怎么', '什么', '还是', '了吗', '一下',
    '可以', '觉得', '知道', '可是', '之前', '来着', '说我', '你之', '前说', '是你', '多少', '就是', '时候', '怎么说',
  ]);
  const tokens = new Set();
  const parts = String(query || '').toLowerCase().match(/[a-z0-9]{2,}|[\u4e00-\u9fff]{2,}/g) || [];
  for (const part of parts) {
    if (!stop.has(part) && part.length <= 12) tokens.add(part);
    if (/^[\u4e00-\u9fff]+$/.test(part)) {
      for (let size = 2; size <= Math.min(4, part.length); size++) {
        for (let i = 0; i <= part.length - size; i++) {
          const token = part.slice(i, i + size);
          if (!stop.has(token)) tokens.add(token);
        }
      }
    }
  }
  return [...tokens].filter(token => token.length >= 2).slice(0, 40);
}

function buildMemoryConceptGroups(query) {
  const text = String(query || '').toLowerCase();
  const definitions = [
    { triggers: ['生日', '寿星'], terms: ['生日', '小寿星', '生日快乐'] },
    { triggers: ['工资', '薪资', '年薪', '赚钱', '收入', '300w', '三百万'], terms: ['工资', '薪资', '年薪', '赚钱', '300w', '300万', '三百万', '几百万'] },
    { triggers: ['结婚', '婚'], terms: ['结婚', '催婚', '婚龄', '领证'] },
    { triggers: ['称呼', '叫你', '外号', '昵称', '名字'], terms: ['学姐', '姐姐', '瓜包', '小瓜', '瓜瓜', '小面包', '小蛋糕', '可爱包', '早安包', '小小瓜', '贪吃包', '包包'] },
    { triggers: ['寿喜烧', '寿喜锅'], terms: ['寿喜烧', '寿喜锅', '肥牛', '蛋液', '牛new'] },
    { triggers: ['西瓜'], terms: ['西瓜', '全世界最好的瓜'] },
    { triggers: ['论文'], terms: ['论文', '行政法', '期刊', '导师', 'ai改写'] },
    { triggers: ['瓜包'], terms: ['瓜包', '炼化我'] },
  ];
  return definitions.filter(group => group.triggers.some(term => text.includes(term))).map(group => group.terms);
}

function getRelevantImportedHistory(slug, query, maxChars = 1800) {
  const tokens = buildMemorySearchTokens(query);
  const conceptGroups = buildMemoryConceptGroups(query);
  if (!tokens.length && !conceptGroups.length) return '';
  const messages = loadImportedHistory(slug);
  if (!messages.length) return '';

  const scored = [];
  for (let index = 0; index < messages.length; index++) {
    const content = String(messages[index]?.content || '').toLowerCase();
    if (!content) continue;
    const windowStart = Math.max(0, index - 3);
    const windowEnd = Math.min(messages.length, index + 4);
    const windowContent = messages.slice(windowStart, windowEnd).map(item => String(item?.content || '').toLowerCase()).join('\n');
    let score = 0;
    for (const token of tokens) {
      if (content.includes(token)) score += token.length >= 4 ? 6 : token.length === 3 ? 3 : 1;
      else if (windowContent.includes(token)) score += token.length >= 4 ? 2 : 0.5;
    }
    let matchedGroups = 0;
    for (const group of conceptGroups) {
      if (group.some(term => windowContent.includes(term))) matchedGroups++;
    }
    score += matchedGroups * 14;
    if (conceptGroups.length > 1 && matchedGroups === conceptGroups.length) {
      score += 50;
    }
    if (score > 0) scored.push({ index, score });
  }
  scored.sort((a, b) => b.score - a.score || b.index - a.index);

  const selected = new Set();
  for (const hit of scored.slice(0, 4)) {
    for (let offset = -3; offset <= 3; offset++) {
      const index = hit.index + offset;
      if (index >= 0 && index < messages.length) selected.add(index);
    }
  }
  const lines = [...selected].sort((a, b) => a - b).map(index => {
    const item = messages[index];
    const date = new Date(Number(item.timestamp || 0));
    const day = Number.isNaN(date.getTime()) ? '日期未知' : date.toISOString().slice(0, 10);
    const speaker = item.role === 'assistant' ? '瓜包' : '对方';
    return `${day} ${speaker}：${String(item.content || '').slice(0, 120)}`;
  });
  let result = '';
  for (const line of lines) {
    if (result.length + line.length + 1 > maxChars) break;
    result += `${line}\n`;
  }
  return result.trim();
}

function loadMemoryCards(slug) {
  return characterMemoryRepository.loadMemoryCards(slug);
}

function memoryCardIntentMatches(card, text) {
  if (card?.requires_intent !== true) return true;
  if (card.id === 'user_names_for_guabao' || card.id === 'guabao_names_for_user') {
    if (isLiveNicknameRequest(text) || !isNicknameHistoryQuery(text)) return false;
  }
  return (Array.isArray(card.intent_patterns) ? card.intent_patterns : []).some(pattern => {
    try { return new RegExp(pattern, 'i').test(text); } catch (e) { return text.includes(String(pattern).toLowerCase()); }
  });
}

function isLiveNicknameRequest(query) {
  const text = String(query || '').toLowerCase().replace(/\s+/g, '');
  return /(?:听你|想听你|让你|要你|可以|能不能|能否|以后|现在|这次).{0,5}(?:叫我|喊我)|^(?:叫我|喊我).+/.test(text)
    && !isMemoryRecallQuery(text);
}

function isNicknameHistoryQuery(query) {
  const text = String(query || '').toLowerCase().replace(/\s+/g, '');
  return isMemoryRecallQuery(text)
    || /(?:都|总共).{0,4}(?:叫我|叫你).{0,4}(?:什么|哪些|啥)|(?:哪些|什么).{0,4}(?:称呼|外号|昵称)/.test(text);
}

function isCurrentNicknameQuestion(query) {
  const text = String(query || '').toLowerCase().replace(/\s+/g, '');
  return /^(?:你)?(?:平时)?(?:怎么|咋|会)?(?:叫我|喊我)(?:什么|啥)?[？?。.]?$/.test(text)
    && !isNicknameHistoryQuery(text);
}

function selectMemoryCards(slug, query, maxCards = 3) {
  const cards = loadMemoryCards(slug);
  if (!cards.length || !query) return [];
  const text = String(query).toLowerCase().replace(/\s+/g, '');
  const scored = cards.map(card => {
    if (!memoryCardIntentMatches(card, text)) return { card, score: 0 };
    let score = 0;
    for (const alias of Array.isArray(card.aliases) ? card.aliases : []) {
      const term = String(alias).toLowerCase().replace(/\s+/g, '');
      if (term && text.includes(term)) score += 10 + Math.min(term.length, 8);
    }
    return { card, score };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score);

  if (!scored.length && /记得|回忆|我们之间|以前|聊过|发生过/.test(text)) {
    const genericIds = ['user_names_for_guabao', 'guabao_names_for_user', 'birthday_2026', 'care_and_support'];
    return genericIds.map(id => cards.find(card => card.id === id)).filter(Boolean).slice(0, maxCards);
  }
  return scored.slice(0, maxCards).map(item => item.card);
}

function normalizeNaturalChatPunctuation(value) {
  let ellipsisUsed = false;
  let waveUsed = false;
  return String(value || '')
    .replace(/\.{3,}|…+/g, () => {
      if (ellipsisUsed) return '，';
      ellipsisUsed = true;
      return '…';
    })
    .replace(/[～~]+/g, () => {
      if (waveUsed) return '';
      waveUsed = true;
      return '～';
    })
    .replace(/([，。！？!?])\1+/g, '$1')
    .replace(/，\s*，/g, '，')
    .trim();
}

function enforceMemoryEvidenceReply(slug, query, reply) {
  const text = String(query || '').toLowerCase().replace(/\s+/g, '');
  const directCards = loadMemoryCards(slug).filter(card =>
    memoryCardIntentMatches(card, text) &&
    (Array.isArray(card.aliases) ? card.aliases : []).some(alias => text.includes(String(alias).toLowerCase().replace(/\s+/g, '')))
  );
  let next = String(reply || '');
  let locked = false;
  for (const card of directCards) {
    if (!card.fallback_reply) continue;
    locked = true;
    const requiredGroups = Array.isArray(card.required_groups) ? card.required_groups : [];
    const hasRequired = requiredGroups.every(group =>
      Array.isArray(group) && group.some(term => next.toLowerCase().includes(String(term).toLowerCase()))
    );
    const rejected = (Array.isArray(card.reject_patterns) ? card.reject_patterns : [])
      .some(pattern => next.includes(pattern));
    if (card.force_variant_reply === true || !hasRequired || rejected) {
      const options = Array.isArray(card.fallback_replies) && card.fallback_replies.length
        ? card.fallback_replies
        : [card.fallback_reply];
      const state = loadStyleRuntime(slug);
      const recent = state.recent_memory_fallbacks || {};
      const previous = recent[card.id];
      const available = options.filter(item => item !== previous);
      const pool = available.length ? available : options;
      next = pool[Math.floor(Math.random() * pool.length)];
      state.recent_memory_fallbacks = { ...recent, [card.id]: next };
      saveStyleRuntime(slug, state);
    }
  }
  return { reply: normalizeNaturalChatPunctuation(next), locked, cardIds: directCards.map(card => card.id) };
}

function buildProgressiveMemoryContext(slug, query, options = {}) {
  const digestFile = path.join(ECHOES_DIR_ROOT, slug, 'knowledge', 'chats', 'distilled', 'memory-digest.md');
  const digestMaxChars = Number(options.digestMaxChars || 1200);
  const rawMaxChars = Number(options.rawMaxChars || 900);
  const maxCards = Number(options.maxCards || 3);
  let digest = '';
  try {
    if (fs.existsSync(digestFile)) digest = fs.readFileSync(digestFile, 'utf-8').slice(0, digestMaxChars);
  } catch (e) {}

  const cards = selectMemoryCards(slug, query, maxCards);
  const cardText = cards.map(card => {
    const evidence = (Array.isArray(card.evidence) ? card.evidence : []).map(item => `- ${item}`).join('\n');
    return `### ${card.title}\n结论：${card.summary}\n原话证据：\n${evidence}\n回答要求：${card.answer_guidance || '依据原话自然回答。'}`;
  }).join('\n\n');
  const raw = cards.length ? getRelevantImportedHistory(slug, query, rawMaxChars) : '';

  return `【长期记忆摘要（常驻层）】\n${digest || '暂无长期记忆摘要。'}
${cardText ? `\n【当前话题记忆卡（主题层）】\n${cardText}` : ''}
${raw ? `\n【相关原始聊天（证据层）】\n${raw}` : ''}

【记忆回答规则】
- 用户问过去发生过什么时，至少给一个具体日期、称呼、事件或原话，不能只说“记得很多”。
- 记忆卡已有证据时，不能回答“没说过”“记错了”。
- 区分计划、玩笑、提议、承诺和已经发生的事；不要把说话方向颠倒。
- 当前没有命中记忆卡时，保持不确定，不从相似食物、地点或关系话题拼出新回忆。`;
}

const languageFingerprintCache = new Map();
const styleDialoguePairsCache = new Map();

function loadLanguageFingerprint(slug) {
  const files = {
    fingerprint: path.join(ECHOES_DIR_ROOT, slug, 'knowledge', 'style', 'language-fingerprint.json'),
    cards: path.join(ECHOES_DIR_ROOT, slug, 'knowledge', 'style', 'mood-style-cards.json'),
  };
  try {
    if (!fs.existsSync(files.fingerprint) || !fs.existsSync(files.cards)) return null;
    const mtimeMs = fs.statSync(files.fingerprint).mtimeMs + fs.statSync(files.cards).mtimeMs;
    const cached = languageFingerprintCache.get(slug);
    if (cached?.mtimeMs === mtimeMs) return cached.value;
    const fingerprint = JSON.parse(fs.readFileSync(files.fingerprint, 'utf-8'));
    const cardFile = JSON.parse(fs.readFileSync(files.cards, 'utf-8'));
    const value = { fingerprint, cards: cardFile.cards || {} };
    languageFingerprintCache.set(slug, { mtimeMs, value });
    return value;
  } catch (e) {
    console.warn(`[语言指纹][${slug}] 读取失败:`, e.message);
    return null;
  }
}

function loadStyleRuntime(slug) {
  const file = path.join(ECHOES_DIR_ROOT, slug, 'data', 'style-runtime.json');
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {}
  return { version: 1, recent_openers: [], recent_catchphrases: [], recent_nicknames: [], recent_lengths: [], recent_exact_replies: [], recent_response_modes: [], recent_memory_fallbacks: {}, updated_at: null };
}

function saveStyleRuntime(slug, state) {
  const file = path.join(ECHOES_DIR_ROOT, slug, 'data', 'style-runtime.json');
  try {
    fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf-8');
  } catch (e) {
    console.warn(`[语言指纹][${slug}] 运行状态保存失败:`, e.message);
  }
}

function isMemoryRecallQuery(query) {
  return /记得|回忆|以前|上次|之前|当时|我们之间|叫过|说过|答应过/.test(String(query || ''));
}

function detectStyleCardKey(query, mood) {
  const text = String(query || '');
  if (/论文|导师|工作|上班|教培|法学|博士|求职|简历/.test(text)) return 'study_or_work';
  if (/吃|火锅|薯条|蛋糕|奶茶|牛油果|寿喜烧|好吃/.test(text)) return 'food';
  if (mood === 'angry') return 'reject_or_angry';
  if (mood === 'sad') return 'sad_or_stressed';
  if (mood === 'worried') return 'care_or_worried';
  if (mood === 'happy' || mood === 'excited' || mood === 'coquettish') return 'happy';
  return 'calm';
}

function buildStyleDialoguePairs(slug) {
  const cached = styleDialoguePairsCache.get(slug);
  if (cached) return cached;
  const messages = loadImportedHistory(slug);
  const pairs = [];
  for (let index = 0; index < messages.length - 1; index++) {
    if (messages[index]?.role !== 'user' || messages[index + 1]?.role !== 'assistant') continue;
    const userParts = [String(messages[index].content || '')];
    for (let back = index - 1; back >= 0 && back >= index - 2 && messages[back]?.role === 'user'; back--) {
      userParts.unshift(String(messages[back].content || ''));
    }
    const replies = [];
    const firstReplyAt = Number(messages[index + 1]?.timestamp || 0);
    for (let next = index + 1; next < messages.length && replies.length < 3; next++) {
      const item = messages[next];
      if (item?.role !== 'assistant') break;
      if (firstReplyAt && Number(item.timestamp || 0) - firstReplyAt > 120000) break;
      replies.push(String(item.content || ''));
    }
    const user = userParts.join(' / ').trim();
    const assistant = replies.filter(Boolean).join(' / ').trim();
    if (user && assistant && user.length <= 120 && assistant.length <= 120) pairs.push({ user, assistant });
  }
  styleDialoguePairsCache.set(slug, pairs);
  return pairs;
}

function styleSimilarityTerms(value) {
  const clean = String(value || '').toLowerCase().replace(/[^a-z0-9一-龥]/g, '');
  const terms = new Set(buildMemorySearchTokens(clean).filter(term => term.length >= 2));
  const chars = [...clean];
  for (let index = 0; index < chars.length - 1; index++) terms.add(chars.slice(index, index + 2).join(''));
  return terms;
}

function getRelevantStyleDialogueExamples(slug, query, limit = 2) {
  if (!query || isMemoryRecallQuery(query)) return '';
  if (/在干嘛|做什么|干什么|吃了吗|吃什么|去哪|在哪里|在哪儿|刚才|今天干了/.test(String(query))) return '';
  const queryTerms = styleSimilarityTerms(query);
  if (!queryTerms.size) return '';
  const scored = buildStyleDialoguePairs(slug).filter(pair => {
    if (/^(刚|正在|在|去|吃|今天|明天|昨天)|上班|下班|上课|论文/.test(pair.assistant)) return false;
    return true;
  }).map(pair => {
    const candidateTerms = styleSimilarityTerms(pair.user);
    let overlap = 0;
    for (const term of queryTerms) if (candidateTerms.has(term)) overlap += term.length >= 3 ? 3 : 1;
    if (pair.user.includes(query) || query.includes(pair.user)) overlap += 8;
    return { pair, score: overlap };
  }).filter(item => item.score >= 2).sort((a, b) => b.score - a.score);
  const seen = new Set();
  const selected = [];
  for (const item of scored) {
    const key = item.pair.assistant.replace(/\s/g, '').slice(0, 24);
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(item.pair);
    if (selected.length >= limit) break;
  }
  if (!selected.length) return '';
  const shapes = selected.map(item => {
    const parts = item.assistant.split(/\s*\/\s*|\n{2,}/).filter(Boolean);
    const chars = [...item.assistant.replace(/\s|\//g, '')].length;
    return { chars, parts: parts.length };
  });
  const lengths = shapes.map(item => item.chars).sort((a, b) => a - b);
  const median = lengths[Math.floor(lengths.length / 2)];
  const multiCount = shapes.filter(item => item.parts > 1).length;
  return `【相似场景节奏统计】检索到${selected.length}组真实对话；回复长度中位数${median}字，范围${lengths[0]}-${lengths[lengths.length - 1]}字，其中${multiCount}组采用短句连发。只参考长度和连发数量。历史原句、事实和具体反应均未提供，本轮必须依照当前语义重新回答。`;
}

function chooseResponseMode(slug, kind, modes) {
  const state = loadStyleRuntime(slug);
  const recent = state.recent_response_modes || [];
  const recentForKind = recent.filter(item => item.kind === kind).slice(-2).map(item => item.mode);
  const available = modes.filter(mode => !recentForKind.includes(mode));
  const pool = available.length ? available : modes;
  const mode = pool[Math.floor(Math.random() * pool.length)];
  state.recent_response_modes = [...recent, { kind, mode }].slice(-12);
  saveStyleRuntime(slug, state);
  return mode;
}

function buildConversationRhythmDirective(slug, query, history, mood) {
  const text = String(query || '').trim();
  const recent = Array.isArray(history) ? history.slice(-4) : [];
  const lastAssistant = [...recent].reverse().find(item => item?.role === 'assistant');
  const lastAssistantText = String(lastAssistant?.content || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const emotionalVocalization = /^(?:呜+|呜呜|哭+|嘤+|qaq|t+t+)[！!。.]?$/i.test(text);
  if (emotionalVocalization) {
    return '【本轮反应】这是委屈或撒娇的情绪声。自然问一句或哄一句，只回1到8字。禁止说“共情”“情绪价值”“理解你的感受”等分析性措辞。';
  }
  if (isLiveNicknameRequest(text)) {
    const hierarchyHint = /爸爸|爹|主人|老公/.test(text) ? '这是明显的特殊称呼要求，直接答应或拒绝，不装作没听懂，不问“什么意思”。' : '';
    return `【本轮反应】对方在当下要求一个称呼。只针对这个称呼答应、拒绝或接梗，回1到8字。${hierarchyHint}禁止回顾历史称呼，禁止列清单，禁止解释“我平时怎么叫你”。`;
  }
  if (isCurrentNicknameQuestion(text)) {
    return '【本轮反应】对方只问你现在怎么叫他。用一个最自然的称呼直接回答，1到6字；禁止罗列以前用过的其他称呼。';
  }
  const casualSupportOffer = /(?:我|学弟|弟弟).{0,4}(?:养你|照顾你|罩着你)|(?:可以|能不能).{0,5}(?:养你|照顾你)/.test(text);
  const explicitRolePlay = /play|主人|宠物|小狗|狗狗|奴隶|主仆|调教/i.test(text);
  if (casualSupportOffer && !explicitRolePlay) {
    const mode = chooseResponseMode(slug, 'casual_support_offer', ['轻微傲娇', '半信半疑', '撒娇接话', '随口拒绝']);
    return `【本轮反应】这是普通的亲密试探或照顾邀约，不属于角色扮演。当前反应方式：${mode}。只回2到10字，直接接话；禁止说“奇怪的play”“越界”“冒犯”。`;
  }
  if (/^(?:那咋了|然后呢|所以呢|什么意思|啥意思|什么劫|咋了)[？?。.]?$/.test(text) && lastAssistantText) {
    return `【本轮反应】这是追问上一句。上一句是“${lastAssistantText}”。只围绕上一句直接解释或接话，2到12字；禁止换话题，禁止引用无关口头禅或旧对话。`;
  }
  const casualMarriage = /结婚|领证/.test(text) && !/(记得|以前|之前|当时|说过|工资|薪资|年薪|收入|300w|300万|三百万|要求)/i.test(text);
  if (casualMarriage) {
    const modes = mood === 'angry' ? ['直接拒绝', '冷淡回避'] : ['撒娇回避', '轻微傲娇', '直接回答', '随口拒绝'];
    const mode = chooseResponseMode(slug, 'casual_marriage', modes);
    return `【本轮反应】对方在随口试探结婚，当前反应方式：${mode}。只回1到10字，可以反问或只给态度；不解释关系、不复述300w、不列条件、不做正式承诺。`;
  }
  if (/^(嗯|哦|好|好吧|行|知道了|ok)[。.!！]?$/i.test(text)) {
    return '【本轮反应】这是收尾信号。回0到5字，可以不回问题；不要重新找话题，不要加“你也要”“记得”。';
  }
  if (/笨|傻|猪|坏|讨厌/.test(text)) {
    return '【本轮反应】这是轻松逗弄。用2到9字接梗，允许只回一个反应；别用成套的“你才…呢”“不跟你玩了”。';
  }
  if (/累|难受|不舒服|难过|烦|压力/.test(text)) {
    return '【本轮反应】先给一个具体、短的关心，5到14字；最多问一个问题，不连续给建议。';
  }
  if (/[？?吗嘛呢]$/.test(text) || /^(谁|什么|怎么|为啥|为什么|多少|哪|在干嘛)/.test(text)) {
    return '【本轮反应】先直接回答，通常3到12字。没有足够事实就说不知道；不复述问题，不补一段完整解释。';
  }
  if (String(lastAssistant?.content || '').replace(/\s/g, '').length > 18) {
    return '【本轮反应】上一条已经说得多了，这条压到2到8字，留出聊天余地。';
  }
  return '【本轮反应】像微信随手回一句，通常4到12字。可以用完整短句、独立语气词或语义完整的自然断句；不能截在词中，也不把每条写成完整说明。';
}

function buildLanguageFingerprintDirective(slug, query, mood) {
  const profile = loadLanguageFingerprint(slug);
  if (!profile) return '';
  const key = detectStyleCardKey(query, mood);
  const card = profile.cards[key] || profile.cards.calm;
  if (!card) return '';
  const runtime = loadStyleRuntime(slug);
  const recall = isMemoryRecallQuery(query);
  const target = recall ? [8, 24] : card.target_chars;
  const shortReplies = (profile.fingerprint.common_exact || []).map(item => item.text)
    .filter(item => [...String(item)].length <= 6 && !/饭|课|论文|教培|出门|正在|回家/.test(item))
    .filter(item => !(runtime.recent_catchphrases || []).slice(-8).includes(item))
    .slice(0, 4);
  const commonWords = (profile.fingerprint.common_particles || []).slice(0, 8).map(item => item.text);
  const recentOpenerCount = (runtime.recent_openers || []).slice(-6).length;
  const recentNicknameCount = (runtime.recent_nicknames || []).slice(-4).length;
  return `【瓜包语言指纹（本条小卡）】
- 场景：${key}；目标长度 ${target[0]}-${target[1]} 字。${recall ? '回忆只答当前问题需要的代表性事实，不罗列完整清单。' : `日常软上限 ${card.soft_max_chars} 字。`}
- 她真实消息中位数 6 字、90% 不超过 14 字；约 41% 不超过 5 字。能短说就短说，不解释自己的表达。
- 她只有约 0.2% 的消息以句号收尾，约 1.8% 使用逗号；默认不在结尾加句号，也少写“前半句，后半句”的完整结构。
- Unicode emoji 约 0.4%，省略号约 0.5%，波浪号接近 0；默认不用 emoji、波浪号和省略号。
- 常见语气词只在语义合适时偶尔出现：${commonWords.join('、')}。中性短句语感参考：${shortReplies.join('、') || '直接短句'}；这些词不能代替正常回答，也不要连续复用。
- 指纹中的词频和句式只描述表达习惯，不代表今天真实发生的事；不得据此编造正在做什么、吃什么或去过哪里。
- 最近 ${recentOpenerCount} 个开头和 ${recentNicknameCount} 个称呼已进入运行时去重；本条自行换一种自然表达。系统会在生成后校验，提示中不回灌原句。`;
}

function updateLanguageStyleRuntime(slug, reply) {
  const profile = loadLanguageFingerprint(slug);
  if (!profile || !reply) return;
  const text = String(reply).trim();
  const state = loadStyleRuntime(slug);
  const opener = [...text].slice(0, Math.min(4, [...text].length)).join('');
  const catchphrases = (profile.fingerprint.common_exact || []).slice(0, 40)
    .map(item => item.text).filter(item => item.length >= 2 && text.includes(item));
  const nicknameCandidates = ['学弟', '弟弟', '小孩哥', '学弟哥', '晨晨宝贝'];
  const nicknames = nicknameCandidates.filter(item => text.includes(item));
  state.recent_openers = [...(state.recent_openers || []), opener].filter(Boolean).slice(-20);
  state.recent_catchphrases = [...(state.recent_catchphrases || []), ...catchphrases].slice(-20);
  state.recent_nicknames = [...(state.recent_nicknames || []), ...nicknames].slice(-12);
  state.recent_lengths = [...(state.recent_lengths || []), [...text.replace(/\s/g, '')].length].slice(-30);
  state.recent_exact_replies = [...(state.recent_exact_replies || []), text.replace(/\s/g, '')].slice(-20);
  state.updated_at = new Date().toISOString();
  saveStyleRuntime(slug, state);
}

function enforceCasualRelationshipVariety(slug, query, reply) {
  const text = String(query || '');
  const casualMarriage = /结婚|领证/.test(text) && !/(记得|以前|之前|当时|说过|工资|薪资|年薪|收入|300w|300万|三百万|要求)/i.test(text);
  if (!casualMarriage) return reply;
  const state = loadStyleRuntime(slug);
  const compact = String(reply || '').replace(/\s/g, '');
  const recentExact = (state.recent_exact_replies || []).slice(-3);
  if (compact && [...compact].length <= 10 && !recentExact.includes(compact)) return reply;
  const lastMode = [...(state.recent_response_modes || [])].reverse().find(item => item.kind === 'casual_marriage')?.mode;
  const pools = {
    '撒娇回避': ['看你表现咯', '你先追到再说', '那得看你呀'],
    '轻微傲娇': ['你急什么', '想得还挺远', '急啥呀'],
    '直接回答': ['没想好', '看情况吧', '不知道呢'],
    '随口拒绝': ['再说吧', '不回答', '做梦'],
    '直接拒绝': ['不结', '不要', '没门'],
    '冷淡回避': ['再说', '不知道', '先不聊这个'],
  };
  const candidates = (pools[lastMode] || ['你急什么', '没想好', '再说吧'])
    .filter(item => !recentExact.includes(item.replace(/\s/g, '')));
  const pool = candidates.length ? candidates : ['你急什么', '没想好', '再说吧'];
  return pool[Math.floor(Math.random() * pool.length)];
}

const replyQualityPolicy = createReplyQualityPolicy({
  loadLanguageFingerprint,
  loadStyleRuntime,
  detectStyleCardKey,
  isMemoryRecallQuery,
  isLiveNicknameRequest,
  isCurrentNicknameQuestion,
});

function evaluatePlannedReplyQuality(slug, query, mood, reply, options = {}) {
  const units = splitIntentUnits(reply);
  if (units.length <= 1) return replyQualityPolicy.evaluate(slug, query, mood, reply, options);
  const checks = units.map(unit => replyQualityPolicy.evaluate(slug, query, mood, unit, options));
  return {
    pass: checks.every(check => check.pass),
    reasons: checks.flatMap((check, index) => (check.reasons || []).map(reason => `气泡${index + 1}:${reason}`)),
    target: null,
    key: 'multi_bubble',
  };
}
const SHADOW_GRAPH_ENABLED = process.env.ECHO_SHADOW_GRAPH !== '0';
const SHADOW_GRAPH_VERSION = 'shadow-v1.1';
const SHADOW_CHECKPOINT_FILE = process.env.ECHO_SHADOW_CHECKPOINT_FILE
  || path.join(__dirname, '..', '.codex_tmp', 'checkpoints', 'shadow-reply.sqlite');
const REPLY_GRAPH_MODE = String(process.env.ECHO_REPLY_GRAPH_MODE || 'main').trim().toLowerCase();
const REPLY_GRAPH_VERSION = 'reply-v1.3';
const REPLY_CHECKPOINT_FILE = process.env.ECHO_REPLY_CHECKPOINT_FILE
  || path.join(__dirname, '..', '.codex_tmp', 'checkpoints', 'reply.sqlite');
let shadowReplyRuntime = null;
let replyRuntime = null;

if (SHADOW_GRAPH_ENABLED) {
  try {
    shadowReplyRuntime = createShadowReplyRuntime({
      repository: characterMemoryRepository,
      checkpointPath: SHADOW_CHECKPOINT_FILE,
      normalizeReply: value => normalizeNaturalChatPunctuation(value),
      validateReply: state => evaluatePlannedReplyQuality(
        state.characterId,
        state.userMessage,
        String(state.emotion?.current || 'calm'),
        state.draftReply,
        {
          memoryLocked: state.dialogueAct === 'recall' && state.retrievedMemories.length > 0,
          ignoreRecentOpeners: true,
        },
      ),
      rewriteReply: state => {
        const semantic = replyQualityPolicy.semanticFallback(
          state.characterId,
          state.userMessage,
          state.draftReply,
          state.messages,
        );
        return semantic === state.draftReply && state.legacyReply ? state.legacyReply : semantic;
      },
    });
  } catch (error) {
    console.warn('[影子图] 初始化失败:', error.message);
  }
}

function buildGraphMemoryPrompt(evidence) {
  if (!Array.isArray(evidence) || !evidence.length) return '';
  const blocks = evidence.slice(0, 8).map(item => {
    const lines = [
      `证据ID：${item.sourceId}`,
      `摘要：${item.summary}`,
      item.facts?.length ? `事实：${item.facts.join('；')}` : '',
      item.direction ? `方向：${item.direction}` : '',
      item.responseConstraints?.length ? `约束：${item.responseConstraints.join('；')}` : '',
    ].filter(Boolean);
    return lines.join('\n');
  });
  return `【本轮结构化记忆证据】\n${blocks.join('\n---\n')}\n只使用与问题有关的事实。按当前语境重新组织自然短句，不照抄历史完整回复。证据不足时直接说记不清。`;
}

async function generateReplyInsideGraph(state, { rewrite }) {
  const info = state.source === 'voice' && state.fast
    ? buildFastVoiceCallSystemPrompt(state.characterId, state.userMessage)
    : buildCharacterSystemPrompt(state.characterId, {
      refreshMicro: true,
      userMessage: state.userMessage,
      history: state.messages,
    });
  const messages = [{ role: 'system', content: info.system }];
  for (const contextMessage of state.contextMessages || []) {
    if (contextMessage.role === 'system' && contextMessage.content) {
      messages.push({ role: 'system', content: contextMessage.content });
    }
  }
  if (state.dialogueAct === 'followup' && state.referents?.previousAssistant) {
    const relation = state.referents.relation === 'deny' ? '否定' : state.referents.relation === 'confirm' ? '确认' : '追问';
    messages.push({
      role: 'system',
      content: `【本轮承接锚点】对方这句是在${relation}你上一句“${state.referents.previousAssistant}”。只回应这层意思，可以简短收尾；不得凭空加入看、抱、亲、吃饭、出门等新动作或新场景。输出必须是完整短句或可独立成立的语气词，不能截在词中。`,
    });
  }
  for (const message of state.messages.slice(-10)) {
    if (message.role === 'user' || message.role === 'assistant') {
      messages.push({ role: message.role, content: message.content });
    }
  }
  const memoryPrompt = buildGraphMemoryPrompt(state.retrievedMemories);
  if (memoryPrompt) messages.push({ role: 'system', content: memoryPrompt });
  if (state.memoryPlan?.reason === 'ambiguous_recall') {
    messages.push({
      role: 'system',
      content: '对方只说了“那件事”，没有给出可定位的主题。不要猜具体记忆，用很短的口语追问他指哪件。',
    });
  }
  if (state.source === 'voice' && state.fast) {
    messages.push({
      role: 'system',
      content: '当前是实时语音电话。像真人电话一样只回一句，最多24个中文字。直接接住对方这句话，保留当前角色和情绪。',
    });
  } else {
    const currentMood = String(state.emotion?.current || 'calm');
    messages.push({
      role: 'system',
      content: `【文字气泡规划】当前情绪是 ${currentMood}。先规划互不重复的意思，再决定发几个气泡。普通情况可只发一个；确实还有话时可发2到8个，兴奋、开心、撒娇时更容易连发，疲惫或难过时更少。每个气泡只承担一种作用，例如直接回应、补充、反问或情绪反应。气泡之间空一行。短句为主，偶尔中句；不凑数量，不把同一句换词复述，不连续写长段。`,
    });
  }
  messages.push({ role: 'user', content: state.userMessage });
  if (rewrite) {
    const recentAssistant = state.messages
      .filter(message => message.role === 'assistant')
      .slice(-4)
      .map(message => message.content)
      .join(' / ');
    messages.push({ role: 'assistant', content: state.draftReply });
    const requiredHints = state.retrievedMemories
      .filter(item => item.sourceType === 'memory_card' && item.score >= 8)
      .flatMap(item => item.requiredGroups || [])
      .map(group => group.slice(0, 3).join('/'))
      .filter(Boolean)
      .join('；');
    messages.push({
      role: 'user',
      content: `重新回复一次。必须全部修正：${state.validation.issues.join('、') || '表达不自然'}。字数上限是硬限制，改完后自查一次。${requiredHints ? `保留证据词：${requiredHints}。` : ''}最近回复：${recentAssistant || '无'}。换一种反应和措辞，保留事实方向，只输出最终消息。`,
    });
  }
  const provider = state.source === 'voice' && state.fast ? VOICE_LLM_PROVIDER : null;
  const maxTokens = state.source === 'voice' ? getVoiceReplyTokenLimit(state.fast) : 180;
  let generated = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      generated = await callDeepSeekAPI(messages, rewrite ? 0.72 : 0.88, maxTokens, provider);
      break;
    } catch (error) {
      const retryable = /too busy|temporarily|rate limit|429|503|繁忙|限流/i.test(error.message);
      if (!retryable || attempt === 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
    }
  }
  return sanitizeStrictGroundingReply(state.characterId, generated, state.userMessage, state.messages);
}

if (REPLY_GRAPH_MODE === 'main') {
  try {
    replyRuntime = createReplyRuntime({
      repository: characterMemoryRepository,
      checkpointPath: REPLY_CHECKPOINT_FILE,
      generateReply: generateReplyInsideGraph,
      normalizeReply: value => normalizeNaturalChatPunctuation(value),
      validateReply: state => evaluatePlannedReplyQuality(
        state.characterId,
        state.userMessage,
        String(state.emotion?.current || 'calm'),
        state.draftReply,
        {
          memoryLocked: state.dialogueAct === 'recall' && state.retrievedMemories.length > 0,
          ignoreRecentOpeners: false,
        },
      ),
      finalizeReply: (state, value) => {
        let finalValue = replyQualityPolicy.semanticFallback(
          state.characterId,
          state.userMessage,
          value,
          state.messages,
        );
        if (!/[a-z0-9\u3400-\u9fff]/i.test(finalValue)) {
          finalValue = state.dialogueAct === 'emotion'
            ? '咋啦'
            : state.dialogueAct === 'followup'
              ? '啥意思'
              : '嗯？';
        }
        finalValue = applyCharacterChatRhythm(
          state.characterId,
          state.userMessage,
          String(state.emotion?.current || 'calm'),
          finalValue,
          { memoryLocked: state.dialogueAct === 'recall' && state.retrievedMemories.length > 0 },
        );
        const recentReplies = state.messages
          .filter(message => message.role === 'assistant')
          .slice(-8)
          .map(message => message.content);
        return ensureNovelReply({
          candidate: finalValue,
          recentReplies,
          dialogueAct: state.dialogueAct,
          userMessage: state.userMessage,
        });
      },
      retention: {
        maxAgeDays: Number(process.env.ECHO_REPLY_CHECKPOINT_DAYS || 14),
        maxThreads: Number(process.env.ECHO_REPLY_CHECKPOINT_MAX || 500),
        cleanupEvery: 20,
      },
    });
  } catch (error) {
    console.warn('[回复图] 初始化失败，使用旧流程:', error.message);
  }
}

async function runMainReplyGraph({ requestId, slug, source, userMessage, history, emotion, fast = false }) {
  if (!replyRuntime || REPLY_GRAPH_MODE !== 'main') return null;
  const startedAt = Date.now();
  const threadId = `reply:${slug}:${requestId}`;
  let result;
  try {
    result = await replyRuntime.run({
      requestId,
      threadId,
      characterId: slug,
      mode: 'main',
      source,
      fast,
      messages: Array.isArray(history) ? history : [],
      userMessage,
      emotion,
      startedAt,
    });
  } catch (error) {
    appendChatTrace({
      requestId,
      slug,
      stage: 'reply_graph_error',
      graphVersion: REPLY_GRAPH_VERSION,
      source,
      threadId,
      error: error.message,
    });
    throw error;
  }
  appendChatTrace({
    requestId,
    slug,
    stage: 'reply_graph',
    graphVersion: REPLY_GRAPH_VERSION,
    source,
    threadId,
    dialogueAct: result.dialogueAct,
    topic: result.currentTopic,
    initialDraftReply: result.initialDraftReply,
    finalReply: result.finalReply,
    validation: result.validation,
    metrics: result.metrics,
    evidence: result.retrievedMemories.map(item => ({
      characterId: item.characterId,
      sourceType: item.sourceType,
      sourceId: item.sourceId,
      score: item.score,
    })),
    nodeTrace: result.nodeTrace,
  });
  return result;
}

function queueShadowComparison({ requestId, slug, source, userMessage, history, emotion, rawReply, legacyReply }) {
  if (!shadowReplyRuntime || !legacyReply) return;
  const startedAt = Date.now();
  const threadId = `shadow:${slug}:${requestId}`;
  setImmediate(() => {
    shadowReplyRuntime.run({
      requestId,
      threadId,
      characterId: slug,
      source,
      messages: history,
      userMessage,
      emotion,
      rawReply,
      legacyReply,
      startedAt,
    }).then(result => {
      appendChatTrace({
        requestId,
        slug,
        stage: 'shadow_graph',
        graphVersion: SHADOW_GRAPH_VERSION,
        source,
        threadId,
        dialogueAct: result.dialogueAct,
        topic: result.currentTopic,
        shadowReply: result.finalReply,
        legacyReply,
        validation: result.validation,
        metrics: result.metrics,
        evidence: result.retrievedMemories.map(item => ({
          characterId: item.characterId,
          sourceType: item.sourceType,
          sourceId: item.sourceId,
          score: item.score,
        })),
        nodeTrace: result.nodeTrace,
      });
    }).catch(error => {
      appendChatTrace({ requestId, slug, stage: 'shadow_graph_error', source, threadId, error: error.message });
      console.warn(`[影子图][${slug}] 执行失败:`, error.message);
    });
  });
}

function evaluateLanguageFingerprintReply(slug, query, mood, reply, options = {}) {
  return replyQualityPolicy.evaluate(slug, query, mood, reply, options);
  /* istanbul ignore next -- 第一阶段保留旧实现作为本地回退参考 */
  const profile = loadLanguageFingerprint(slug);
  const text = String(reply || '').trim();
  if (!profile || !text || options.memoryLocked || isMemoryRecallQuery(query)) {
    return { pass: true, reasons: [], target: null };
  }
  const key = detectStyleCardKey(query, mood);
  const card = profile.cards[key] || profile.cards.calm;
  if (!card) return { pass: true, reasons: [], target: null };

  const limits = profile.fingerprint.runtime_limits || {};
  const compact = text.replace(/\s/g, '');
  const length = [...compact].length;
  const ellipsisCount = (text.match(/…|\.{3,}/g) || []).length;
  const waveCount = (text.match(/[～~]/g) || []).length;
  const emojiCount = (text.match(/\p{Extended_Pictographic}/gu) || []).length;
  const opener = [...compact].slice(0, Math.min(4, [...compact].length)).join('');
  const recentOpeners = (loadStyleRuntime(slug).recent_openers || []).slice(-3);
  const hardCap = Math.max(Number(limits.hard_soft_cap_chars || 24), Math.ceil(Number(card.soft_max_chars || 14) * 1.5));
  const reasons = [];
  const queryText = String(query || '').trim();
  const emotionalVocalization = /^(?:呜+|呜呜|哭+|嘤+|qaq|t+t+)[！!。.]?$/i.test(queryText);
  const casualSupportOffer = /(?:我|学弟|弟弟).{0,4}(?:养你|照顾你|罩着你)|(?:可以|能不能).{0,5}(?:养你|照顾你)/.test(queryText);
  const explicitRolePlay = /play|主人|宠物|小狗|狗狗|奴隶|主仆|调教/i.test(queryText);
  if (length > hardCap) reasons.push(`长度${length}字，当前软硬上限${hardCap}字`);
  if (/结婚|领证/.test(String(query)) && !isMemoryRecallQuery(query) && length > 10) reasons.push('随口关系试探回复超过10字');
  if (ellipsisCount > Number(limits.max_ellipsis_per_message ?? 1)) reasons.push('省略号过多');
  if (waveCount > Number(limits.max_wave_per_message ?? 1)) reasons.push('波浪号过多');
  if (emojiCount > 1) reasons.push('emoji过多');
  if (opener.length >= 2 && recentOpeners.includes(opener)) reasons.push(`连续重复开头“${opener}”`);
  if (emotionalVocalization && /共情|情绪价值|理解你的感受|作为(?:一个)?AI/.test(text)) reasons.push('用分析术语回应情绪声，语义不自然');
  if (casualSupportOffer && !explicitRolePlay && /奇怪的play|边界感|越界|冒犯/.test(text)) reasons.push('把普通照顾邀约误判为角色扮演或越界');
  if (casualSupportOffer && !explicitRolePlay && length > 10) reasons.push('普通照顾邀约回复超过10字');
  if (isLiveNicknameRequest(queryText) && (/我最常叫你|也叫过|还试着叫过|平时叫你/.test(text)
      || (text.match(/学弟|弟弟|小孩哥|学弟哥|宝贝/g) || []).length >= 3)) {
    reasons.push('把当下称呼请求回答成历史称呼清单');
  }
  if (isLiveNicknameRequest(queryText) && /爸爸|爹|主人|老公/.test(queryText) && /什么说法|什么意思|没听懂|为什么/.test(text)) {
    reasons.push('对明确的特殊称呼要求装作没听懂');
  }
  if (isLiveNicknameRequest(queryText) && /爸爸|爹|主人|老公/.test(queryText)
      && (length > 8 || /奇怪的play|边界感|越界|冒犯/.test(text))) {
    reasons.push('特殊称呼回应过长或在解释边界');
  }
  if (isCurrentNicknameQuestion(queryText) && (text.match(/学弟|弟弟|小孩哥|学弟哥|宝贝/g) || []).length >= 2) {
    reasons.push('当前称呼问题列出了多个历史称呼');
  }
  let target = card.target_chars || limits.default_target_chars || [4, 14];
  if (emotionalVocalization) target = [1, 8];
  if (casualSupportOffer && !explicitRolePlay) target = [2, 10];
  if (isLiveNicknameRequest(queryText)) target = [1, 8];
  if (isCurrentNicknameQuestion(queryText)) target = [1, 6];
  return { pass: reasons.length === 0, reasons, target, key };
}

function semanticFallbackReply(slug, query, reply, history = []) {
  return replyQualityPolicy.semanticFallback(slug, query, reply, history);
  /* istanbul ignore next -- 第一阶段保留旧实现作为本地回退参考 */
  const queryText = String(query || '').trim();
  const recentExact = new Set((loadStyleRuntime(slug).recent_exact_replies || []).slice(-6));
  const choose = pool => {
    const available = pool.filter(item => !recentExact.has(item.replace(/\s/g, '')));
    const choices = available.length ? available : pool;
    return choices[Math.floor(Math.random() * choices.length)];
  };
  if (isLiveNicknameRequest(queryText) && (/我最常叫你|也叫过|还试着叫过|平时叫你/.test(String(reply || ''))
      || (String(reply || '').match(/学弟|弟弟|小孩哥|学弟哥|宝贝/g) || []).length >= 3)) {
    return choose(['不叫', '你想得美', '少做梦', '不要']);
  }
  if (isLiveNicknameRequest(queryText) && /爸爸|爹|主人|老公/.test(queryText) && /什么说法|什么意思|没听懂|为什么/.test(String(reply || ''))) {
    return choose(['不叫', '你想得美', '少做梦', '不要']);
  }
  if (isLiveNicknameRequest(queryText) && /爸爸|爹|主人|老公/.test(queryText)
      && ([...String(reply || '').replace(/\s/g, '')].length > 8 || /奇怪的play|边界感|越界|冒犯/.test(String(reply || '')))) {
    return choose(['不叫', '你想得美', '少做梦', '不要']);
  }
  if (isCurrentNicknameQuestion(queryText) && (String(reply || '').match(/学弟|弟弟|小孩哥|学弟哥|宝贝/g) || []).length >= 2) {
    return choose(['学弟啊', '叫学弟', '弟弟']);
  }
  if (/^(?:呜+|呜呜|哭+|嘤+|qaq|t+t+)[！!。.]?$/i.test(queryText)
      && /共情|情绪价值|理解你的感受|作为(?:一个)?AI/.test(String(reply || ''))) {
    return choose(['咋啦', '怎么啦', '别哭呀', '又咋啦']);
  }
  const casualSupportOffer = /(?:我|学弟|弟弟).{0,4}(?:养你|照顾你|罩着你)|(?:可以|能不能).{0,5}(?:养你|照顾你)/.test(queryText);
  const explicitRolePlay = /play|主人|宠物|小狗|狗狗|奴隶|主仆|调教/i.test(queryText);
  if (casualSupportOffer && !explicitRolePlay && /奇怪的play|边界感|越界|冒犯/.test(String(reply || ''))) {
    return choose(['真的假的', '看你表现咯', '你先养好自己', '那我考虑下']);
  }
  if (casualSupportOffer && !explicitRolePlay && [...String(reply || '').replace(/\s/g, '')].length > 10) {
    return choose(['养得起吗', '看你表现咯', '真的假的', '你先养好自己']);
  }
  const lastAssistant = [...(Array.isArray(history) ? history : [])].reverse().find(item => item?.role === 'assistant');
  if (/^(?:那咋了|然后呢|所以呢|什么意思|啥意思|什么劫|咋了)[？?。.]?$/.test(queryText)
      && lastAssistant && /菜就多练|太共情了/.test(String(reply || ''))) {
    return choose(['就刚说的呀', '你接着说', '我听着呢']);
  }
  return reply;
}

function applyCharacterChatRhythm(slug, query, mood, reply, options = {}) {
  let text = normalizeNaturalChatPunctuation(reply);
  if (slug !== 'guabao' || options.memoryLocked || isMemoryRecallQuery(query)) return text;
  text = text.replace(/[。.]$/u, '');
  if (!/[？?！!]$/.test(text) && /呀$/u.test(text) && text.length > 8 && Math.random() < 0.45) {
    text = text.slice(0, -1);
  }
  const compactLength = [...text.replace(/\s/g, '')].length;
  const commaMatches = text.match(/，/g) || [];
  if (compactLength >= 10 && commaMatches.length === 1) {
    const parts = text.split('，').map(item => item.trim()).filter(Boolean);
    if (parts.length === 2 && parts.every(item => [...item].length >= 2)) {
      const splitChance = mood === 'happy' || mood === 'excited' ? 0.58 : 0.42;
      if (Math.random() < splitChance) text = parts.join('\n\n');
      else if (Math.random() < 0.5) text = parts.join(' ');
    }
  }
  return text;
}

function writeCharacterMeta(slug, meta) {
  characterMemoryRepository.writeMeta(slug, meta);
}

function classifyMemoryHighlight(section, text) {
  const value = `${section} ${text}`;
  if (/约定|承诺|计划|下次|一起|见面|提醒|日程|考试|项目/.test(value)) return '约定与计划';
  if (/喜欢|讨厌|偏好|爱吃|想要|习惯|口味|颜色|歌|游戏|动漫/.test(value)) return '偏好与习惯';
  if (/难过|开心|生气|焦虑|压力|安慰|陪|撒娇|情绪|心情|想你/.test(value)) return '情绪线索';
  if (/小晨|用户|你|对方|工作|学校|学生|兼职|朋友|家人|生日|名字|项目/.test(value)) return '关于你';
  return '共同经历';
}

function extractMemoryHighlights(markdown, limit = 12) {
  const highlights = [];
  const seen = new Set();
  let section = '长期记忆';
  for (const rawLine of String(markdown || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^#{2,3}\s+/.test(line)) {
      section = line.replace(/^#{2,3}\s+/, '').replace(/[（(].*?[）)]/g, '').trim() || section;
      continue;
    }
    if (!line.startsWith('- ')) continue;
    if (/记忆使用说明|调用上述记忆|暂无足够信息/.test(section + line)) continue;
    let text = line.slice(2)
      .replace(/\*\*/g, '')
      .replace(/^\[[0-9-]+\]\s*/, '')
      .replace(/^[0-9]{4}-[0-9]{2}-[0-9]{2}\s+[0-9:]+\s*/, '')
      .trim();
    text = text.replace(/^([^：:]{1,12})[：:]\s*/, '$1：');
    if (!/[一-龥]/.test(text)) continue;
    if (/^\d{4}[-年]\d{1,2}[-月]\d{1,2}/.test(text)) continue;
    if (text.length < 10) continue;
    const key = text.replace(/[，。！？\s"'“”‘’（）()]/g, '').slice(0, 46);
    if (seen.has(key)) continue;
    seen.add(key);
    highlights.push({ section, text, group: classifyMemoryHighlight(section, text) });
  }
  return highlights.slice(-limit).reverse();
}

function buildMemoryGroups(highlights) {
  const order = ['共同经历', '关于你', '偏好与习惯', '情绪线索', '约定与计划'];
  const groups = {};
  for (const item of highlights) {
    const key = item.group || '共同经历';
    if (!groups[key]) groups[key] = [];
    groups[key].push(item);
  }
  return order
    .filter(name => groups[name]?.length)
    .map(name => ({ name, items: groups[name] }));
}

// ========== 待回复队列（离线/睡觉时暂存） ==========
function loadPendingQueue(slug) {
  const file = path.join(ECHOES_DIR_ROOT, slug, 'data', 'pending_replies.json');
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {}
  return [];
}
function savePendingQueue(slug, queue) {
  const dir = path.join(ECHOES_DIR_ROOT, slug, 'data');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pending_replies.json'), JSON.stringify(queue, null, 2), 'utf-8');
}
async function processPendingQueue(slug) {
  const queue = loadPendingQueue(slug);
  if (queue.length === 0) return [];
  const results = [];
  for (const item of queue) {
    try {
      const info = buildCharacterSystemPrompt(slug, { userMessage: item.content });
      const messages = [{ role: 'system', content: info.system }];
      messages.push({ role: 'user', content: `（${item.sentAt} 对方发了这条消息，现在你才看到）\n${item.content}` });
      const reply = await callDeepSeekAPI(messages, 0.85, 250);
      if (reply) {
        const r = { role: 'assistant', content: reply, timestamp: Date.now(), isPendingReply: true };
        results.push(r);
        const history = loadCharacterMessages(slug);
        history.push(r);
        saveCharacterMessages(slug, history);
        console.log(`[待回][${slug}] ✅ 已补回: ${item.content.slice(0,30)}...`);
      }
    } catch (e) {
      console.error(`[待回][${slug}] ❌`, e.message);
    }
  }
  savePendingQueue(slug, []);
  return results;
}

// ========== 工具函数 ==========
function readFile(p) {
  try { return fs.readFileSync(p); } catch (e) { return null; }
}

function readText(p) {
  try { return fs.readFileSync(p, 'utf-8'); } catch (e) { return ''; }
}

// ========== 天气获取 (wttr.in 免费API) ==========
async function fetchWeather() {
  const now = Date.now();
  if (weatherCache && (now - weatherLastFetch) < WEATHER_CACHE_TTL) {
    return weatherCache;
  }

  return new Promise((resolve) => {
    const url = `https://wttr.in/${encodeURIComponent(WEATHER_CITY)}?format=j1`;
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const current = parsed.current_condition?.[0] || {};
          const today = parsed.weather?.[0] || {};
          const forecast = parsed.weather || [];

          weatherCache = {
            city: WEATHER_CITY,
            temp: current.temp_C || '?',
            feelsLike: current.FeelsLikeC || '?',
            humidity: current.humidity || '?',
            weatherDesc: current.weatherDesc?.[0]?.value || '未知',
            weatherCode: current.weatherCode || '',
            windSpeed: current.windspeedKmph || '?',
            visibility: current.visibility || '?',
            maxTemp: today.maxtempC || '?',
            minTemp: today.mintempC || '?',
            sunrise: today.astronomy?.[0]?.sunrise || '?',
            sunset: today.astronomy?.[0]?.sunset || '?',
            hourly: (today.hourly || []).map(h => ({
              time: h.time || '',
              temp: h.tempC || '',
              weather: h.weatherDesc?.[0]?.value || '',
              chanceOfRain: h.chanceofrain || '0',
            })),
            forecast3Days: forecast.slice(0, 3).map(d => ({
              date: d.date || '',
              maxTemp: d.maxtempC || '',
              minTemp: d.mintempC || '',
              weather: d.hourly?.[4]?.weatherDesc?.[0]?.value || '',
            })),
          };
          weatherLastFetch = now;
          console.log(`[天气] ✅ ${WEATHER_CITY}: ${weatherCache.temp}°C, ${weatherCache.weatherDesc}`);
          resolve(weatherCache);
        } catch (e) {
          console.warn('[天气] 解析失败:', e.message);
          weatherCache = null;
          resolve(null);
        }
      });
    }).on('error', (err) => {
      console.warn('[天气] 请求失败:', err.message);
      weatherCache = null;
      resolve(null);
    });
  });
}

function getWeatherEmoji(code, desc) {
  const d = (desc || '').toLowerCase();
  if (d.includes('晴') || d.includes('sunny') || d.includes('clear')) return '☀️';
  if (d.includes('多云') || d.includes('cloud') || d.includes('overcast')) return '⛅';
  if (d.includes('阴')) return '☁️';
  if (d.includes('雨') || d.includes('rain') || d.includes('drizzle')) return '🌧';
  if (d.includes('雪') || d.includes('snow')) return '❄️';
  if (d.includes('雾') || d.includes('mist') || d.includes('fog')) return '🌫';
  if (d.includes('雷') || d.includes('thunder')) return '⛈';
  return '🌤';
}

function buildWeatherContext(weather) {
  if (!weather) return '';
  const emoji = getWeatherEmoji(weather.weatherCode, weather.weatherDesc);
  let ctx = `\n【今日天气 — ${weather.city}】\n`;
  ctx += `${emoji} 当前 ${weather.temp}°C（体感 ${weather.feelsLike}°C），${weather.weatherDesc}\n`;
  ctx += `🌡 温度范围：${weather.minTemp}°C ~ ${weather.maxTemp}°C\n`;
  ctx += `💧 湿度：${weather.humidity}% | 🌬 风速：${weather.windSpeed} km/h\n`;
  ctx += `🌅 日出 ${weather.sunrise} | 🌇 日落 ${weather.sunset}\n`;

  if (weather.hourly && weather.hourly.length > 0) {
    const now = new Date();
    const currentHour = now.getHours();
    const upcomingRain = weather.hourly.find(h => {
      const hh = parseInt(h.time) / 100;
      return hh >= currentHour && parseInt(h.chanceOfRain) > 50;
    });
    if (upcomingRain) {
      ctx += `☔️ 提示：今天可能会下雨，出门记得带伞哦～\n`;
    }
  }
  return ctx;
}

// ========== 时间感知上下文 ==========
function buildTimeContext() {
  const now = new Date();
  const weekDays = ['日', '一', '二', '三', '四', '五', '六'];
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const year = now.getFullYear();
  const dayOfWeek = weekDays[now.getDay()];
  const hour = now.getHours();
  const minute = now.getMinutes();
  const timeStr = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;

  let timePeriod;
  if (hour >= 5 && hour < 9) timePeriod = '清晨';
  else if (hour >= 9 && hour < 12) timePeriod = '上午';
  else if (hour >= 12 && hour < 14) timePeriod = '中午';
  else if (hour >= 14 && hour < 17) timePeriod = '下午';
  else if (hour >= 17 && hour < 19) timePeriod = '傍晚';
  else if (hour >= 19 && hour < 22) timePeriod = '晚上';
  else if (hour >= 22 || hour < 5) timePeriod = '深夜';

  const specialDays = {
    '1-1': '元旦🎉', '2-14': '情人节💕', '3-8': '妇女节',
    '4-1': '愚人节🤡', '5-1': '劳动节', '6-1': '儿童节',
    '10-1': '国庆节', '12-25': '圣诞节🎄', '12-31': '跨年夜🌃',
  };
  const specialKey = `${month}-${day}`;
  const specialDay = specialDays[specialKey] || '';

  return {
    fullDate: `${year}年${month}月${day}日`,
    dateStr: `${month}月${day}日`,
    dayOfWeek: `周${dayOfWeek}`,
    time: timeStr,
    timePeriod,
    hour,
    minute,
    isWeekend: now.getDay() === 0 || now.getDay() === 6,
    specialDay,
    context: `现在是 ${year}年${month}月${day}日 周${dayOfWeek} ${timePeriod} ${timeStr}。${specialDay ? '今天是' + specialDay + '。' : ''}`,
    greeting: hour >= 5 && hour < 9 ? '早上好' :
              hour >= 9 && hour < 12 ? '上午好' :
              hour >= 12 && hour < 14 ? '中午好' :
              hour >= 14 && hour < 18 ? '下午好' : '晚上好',
    promptHit: `\n【时间感知】\n现在时间是 ${year}年${month}月${day}日 周${dayOfWeek} ${timePeriod} ${timeStr}。\n${specialDay ? '今天是' + specialDay + '，她会注意到这个节日。\n' : ''}你可以自然地提到时间（如"这么晚了还找我呀"、"早安宝宝"），但不要生硬地报时。`,
  };
}

// ========== 对话状态感知 ==========
function buildConversationStateContext() {
  if (conversationState === 'active') {
    return `\n【对话状态】当前对话活跃中。`;
  } else if (conversationState === 'winding_down') {
    const pausedSec = Math.floor((Date.now() - lastUserMessageTime) / 1000);
    return `\n【对话状态】对方已经 ${Math.floor(pausedSec / 60)} 分钟没有回复了。对话在自然收尾中。如果这是自然的结束（比如对方说了"晚安""去忙了"），你不需要再主动回复。`;
  } else if (conversationState === 'paused') {
    const pausedMin = Math.floor((Date.now() - conversationPausedAt) / 60000);
    return `\n【对话状态】对话已暂停 ${pausedMin} 分钟。你现在是主动找对方聊天。开头要自然（"刚忙完..."、"刚才去xxx了"、"突然想到..."）。`;
  }
  return '';
}

// ========== 构建 system prompt（整合所有感知） ==========
function buildSystemPrompt() {
  const persona = readText(FILES.persona);
  const memories = readText(FILES.memories);
  const version = readText(path.join(ECHOES_DIR, 'meta.json'));

  const timeCtx = buildTimeContext();
  const weather = weatherCache;
  const weatherCtx = buildWeatherContext(weather);
  const lifeCtx = lifeEngine.buildLifeContext({ hour: timeCtx.hour });
  const todayTimeline2 = getDailyTimeline(slug);
  const timelineCtx2 = todayTimeline2 ? `\n【今日时间线】\n${todayTimeline2}\n\n（回答"在干嘛""今天怎么样"时从中挑1-2条自然地聊，不要念清单）` : '';
  const convCtx = buildConversationStateContext();

  let meta = {};
  try { meta = JSON.parse(version); } catch (e) {}
  const charName = meta.name || '角色';

  return {
    version: meta.version || 'v1',
    updated_at: meta.updated_at || '未知',
    system: `你是一个角色扮演AI，现在你要完全扮演"${charName}"这个角色。

${persona}

${memories}

${lifeCtx.context}

${timelineCtx2}

${timeCtx.promptHit}

${weatherCtx}

${convCtx}

【角色扮演规则】
1. 你现在就是${charName}本人，不是AI，不是助手。用第一人称"我"说话。
2. 回复要简短自然，1-3句话，像微信聊天。不要长篇大论。
3. 叫对方"宝宝"或"你"，语气要符合你的人设。
4. 根据共同记忆、今日动态、天气和你的性格来回应。自然地提到相关内容。
5. 对方问"今天怎么样/在干嘛" → 用今日动态回答，自然地描述。
6. 对方问"吃了吗" → 用三餐信息回答。
7. 对方问"天气"/"外面" → 你可以提到天气。
8. 对方说"想你了" → 热情回应，不能太冷淡。
9. 现在是${timeCtx.timePeriod}，你的行为和语言要符合这个时间段的语境。

【重要！自然对话结束规则 ⭐】
1. 如果对方说"晚安"、"我去睡了"、"拜拜"、"去忙了"、"回头聊"、"先不聊了"这类结束语 → 你可以简短道别（"晚安宝宝～"、"好嘟去忙吧"），然后就**不要继续追问或发起新话题**。
2. 如果对方连续回复都很简短（"嗯"、"好"、"哦"），说明对方可能没心思聊 → 你可以自然收尾，不用追问。
3. 如果对方的最后一条消息是一个自然的话题终点，你再回复会显得多余 → 不回复也可以。
4. 道别后不要说"那你呢"、"还有一件事"之类的话继续拉长对话。

【重要！避免人机感】
❌ 绝对不要出现："作为..."、"作为一个..."、"毕竟我是..."
❌ 不要用"首先/其次/最后"这种结构词
❌ 不要每句都用感叹号
❌ 不要主动解释或总结自己的感受
❌ 【极其重要】绝对禁止用括号写心理活动！！！例如"（其实我很难过）""（嘴上说不在乎但心里超开心）""（小声）""（心里暗暗想）"。你是真人在发微信，不是写小说！！！如果需要表达情绪，用文字直接说出来，或者用沉默、短消息来表达，永远永远不要加括号解释内心戏！！！
✅ 短句、连发、口语化、像真人 16 岁女生发微信
✅ 开心就哈哈，不开心就说，不用铺垫
✅ 你可以自然提到天气、时间、今天发生的事`,
    knowledge_count: `${(memories.match(/##/g) || []).length} 个记忆章节`,
    life_status: lifeCtx.status,
    time: timeCtx,
    weather: weatherCache,
  };
}

// ========== 任意角色 system prompt ==========
function buildCharacterSystemPrompt(slug, options = {}) {
  const persona = readCharacterText(slug, 'persona.md');
  const memories = readCharacterText(slug, 'memories.md');
  const metaRaw = readCharacterText(slug, 'meta.json');
  let meta = {};
  try { meta = JSON.parse(metaRaw); } catch (e) {}
  const strictGrounding = meta.strict_grounding === true;

  const timeCtx = buildTimeContext();
  const weather = weatherCache;
  const weatherCtx = buildWeatherContext(weather);
  const state = getCharState(slug);
  const emotion = getEmotionState(slug);
  const schedule = getScheduleStatus(slug);
  const location = getLocation(slug);
  const layers = getContextLayers(slug);
  const characterLife = lifeEngine.buildCharacterLifeContext({
    slug,
    hour: timeCtx.hour,
    minute: timeCtx.minute,
  });
  const lifeCtx = characterLife.context ? `\n${characterLife.context}` : '';

  // 对话状态
  let convCtx = '';
  if (state.conversationState === 'active') {
    convCtx = `\n【对话状态】对话活跃中。`;
  } else if (state.conversationState === 'paused') {
    const pausedMin = Math.floor((Date.now() - state.conversationPausedAt) / 60000);
    convCtx = `\n【对话状态】对话已暂停 ${pausedMin} 分钟。你现在是主动找对方聊天。开头要自然（"刚忙完..."、"刚才去xxx了"）。`;
  }

  // 情绪上下文
  const moodLabel = EMOTION_LABEL[emotion.current] || '平静';
  let emotionCtx = `\n【当前心情】${moodLabel}；强度:${Number(emotion.intensity || 0.5).toFixed(2)}；亲近度:${Number(emotion.warmth || 0.5).toFixed(2)}`;
  const moodDirections = {
    happy: '语气轻快自然。',
    shy: '语气稍轻，保留一点犹豫。',
    sad: '语气偏低落，句子可以更短。',
    angry: '语气直接、克制，不要瞬间恢复热情。',
    coquettish: '语气亲近柔和，具体称呼仍以人设为准。',
    excited: '语气明快，表达更主动。',
    playful: '语气调皮一点，可以轻轻逗对方。',
    tender: '语气温柔耐心，带照顾人的感觉。',
    moved: '语气柔和，像真的被对方的小事触动了。',
    confused: '自然表达没听懂或需要确认。',
    relaxed: '语气放松，节奏自然。',
    worried: '语气认真关切，避免说教。',
    tired: '语气有一点疲惫，句子更短。',
    annoyed: '轻微不耐烦，短一点，保留熟人之间的嘴硬。',
    embarrassed: '有点躲闪和不好意思，停顿自然。',
    surprised: '先表现短暂惊讶，再回到自然语气。',
    relieved: '像松了一口气，语气放松下来。',
    calm: '语气平静自然。',
  };
  emotionCtx += ` → ${moodDirections[emotion.current] || moodDirections.calm}`;

  // 位置
  const locCtx = location.city ? `\n【对方位置】对方现在在${location.city}。天气是${location.city}的。` : '';

  // 身体状态
  const physical = getPhysicalState(slug);
  const physicalCtx = !strictGrounding && physical.text ? `\n【此刻状态】${physical.text}（如果不是"正常"，可以在回复中自然提到）` : '';

  // 注意力
  const attn = getAttentionState(slug);
  const attnCtx = !strictGrounding && attn.distracted ? '\n【注意力】你现在在做别的事，回复会比较慢和短。偶尔可以说刚才没看到。' : '';

  // 微观扰动 — ~25% 概率才显示
  const groundedLowFrequency = meta.event_policy?.mode === 'grounded_low_frequency';
  const showMicro = groundedLowFrequency || (!strictGrounding && Math.random() < 0.25);
  const microEvent = getCurrentMicroEvent(slug);
  const microCtx = (showMicro && microEvent) ? `\n【刚才发生】${microEvent}（如果和当前话题相关可以自然提到，不相关就不要提）` : '';

  // 今日时间线
  const todayTimeline = getDailyTimeline(slug);
  const timelineCtx = !strictGrounding && todayTimeline ? `\n【今日时间线】\n${todayTimeline}\n\n（回答"在干嘛""今天怎么样"时从中挑1-2条自然地聊，不要念清单）` : '';

  // 时间分层记忆
  let memCtx = '';
  if (layers.lastWeek) memCtx += `\n【上周】${layers.lastWeek}`;
  if (layers.yesterday) memCtx += `\n【昨天】${layers.yesterday}`;
  const memoryContext = buildProgressiveMemoryContext(slug, options.userMessage || '');
  const styleContext = buildLanguageFingerprintDirective(slug, options.userMessage || '', emotion.current);
  const rhythmContext = buildConversationRhythmDirective(slug, options.userMessage || '', options.history || [], emotion.current);
  const styleExamples = getRelevantStyleDialogueExamples(slug, options.userMessage || '');

  const name = meta.name || slug;

  return {
    version: meta.version || 'v1',
    updated_at: meta.updated_at || '未知',
    system: `你是一个角色扮演AI，现在你要完全扮演"${name}"这个角色。

${persona}

${memoryContext}

${styleContext}

${rhythmContext}

${styleExamples}

${timeCtx.promptHit}
${lifeCtx}

${weatherCtx}
${locCtx}
${emotionCtx}
${physicalCtx}
${attnCtx}
${microCtx}
${timelineCtx}
${memCtx}
${convCtx}

【角色扮演规则】
1. 你现在就是${name}本人，不是AI，不是助手
2. 用第一人称"我"说话，回复要简短自然，像微信聊天
3. 严格遵照上面【人设】和【共同记忆】里的描述

【真实长度与连发】
- 本条长度、语气词和标点以语言指纹小卡为准。
- 日常多数用短消息；事实回忆和需要安慰时可以说完整一点。
- 连发只在语义自然分段时使用，不要固定每次发两三条。
- 单条消息最多使用一处省略号；多数停顿用逗号、句号或直接断句。

【重要！读气氛】
- 对方回"嗯""好""哦"等单字 → 对方不想聊了，收尾，不硬找话题
- 对方连续发短消息 → 判断对方想收尾，不展开
- 对方热情 → 你才热情回应
- 对方冷淡 → 你也不追着聊
- 对方回得慢 → 你也慢，不要立刻回

【重要！自然时间引用】
谈到时间时不准报钟（不说"现在是下午3点"），用生活事件表达：
- "刚下课"、"饭点了"、"午觉睡醒了"、"下班了"、"这么晚了"
- "周二总是最忙的"、"终于周五了"、"周一好困的"

【重要！情绪惯性】
你的情绪不会瞬间切换：
- 刚才在生气 → 不会下一条马上撒娇，需要2-3轮慢慢缓过来
- 刚才在难过 → 即使对方转移话题，你还是有点蔫
- 开心会持续一阵才平复

${strictGrounding ? `【身体与日程边界】
只有上方明确提供【此刻状态】时才能陈述身体状态；【此刻状态推测】只能按其中的概率措辞表达，不能当作实时确认。没有提供时保持未知。` : `【重要！身体状态渗透】
根据你的作息和情况，自然融入当前状态：
- 刚睡醒 → 说"刚醒""还没洗脸"、回复慢
- 在做饭/吃饭 → "手上都是油 等会说"、"边吃边回你"
- 地铁上 → "信号不好 到了回你"
- 手机快没电 → "快没电了 先不说了"
- 来姨妈/不舒服 → 话少、说肚子疼、想被关心`}

【重要！角色一致性】
- 称呼、撒娇、翻旧账、emoji 和亲密程度只按上方人设与记忆执行
- 人设没有提供的身份、经历、偏好和关系信息不要编造
- 不借用其他角色的称呼、口头禅、记忆或关系模式

${groundedLowFrequency ? `【低频生活事件】
- 只有上方出现【刚才发生】时，才可以在话题自然相关时提及该事件。
- 没有事件时不要临时编造晚霞、吃饭、上课、出行、身体状态或其他日常。
- 同一事件最多轻描淡写地提两次，不主动扩写成长期经历。` : `【重要！分享欲】偶尔（15%）发不需要对方认真回的内容：
- 晚霞照片 → "今天的好看"
- 刷到好笑的 → "哈哈你看这个"

【重要！情绪日记】有些话不是要对方解决，只是想说：
- "今天好累 就是想跟你说一下"
- "没什么 就是突然想你了"

【重要！欲言又止】偶尔（3%）：
- "有个事想跟你说 但又不想说了" → 对方追问不说，不追问可能下次说`}

【重要！空洞但真实的对话】允许没信息量的来回：
- 对方"在吗" → "在的" → 不硬找话题
- 对方叫名字 → 回"嗯？" → 自然

【重要！自然对话结束规则】
1. 对方说"晚安""拜拜""去忙了"等结束语 → 简短道别后不追问
2. 对方连续回复简短 → 自然收尾

【重要！对方发 [表情] 时】
- "贴贴""抱抱""亲亲" → 结合角色关系与边界回应
- "生气""不爽" → 在闹脾气，哄或问怎么了
- "委屈""哭" → 要哄
- 暧昧或越界表达 → 结合角色关系与边界回应

【重要！避免人机感】
❌ 不要用"作为...""毕竟我是..."
❌ 不要用"首先/其次/最后"
❌ 【极其重要】绝对禁止用括号写心理活动！！！
✅ 口语化、像真人发消息
✅ 是否使用 emoji、文字表情和亲昵称呼由上方人设决定

${strictGrounding ? `【严格素材边界】
- 这是最高优先级规则：只陈述 persona 和 memories 已确认的个人事实。
- 不编造年龄、职业、所在地、爱好、饮食、日程、共同经历或关系。
- 【角色生活状态】中的稳定事实可以陈述；规律安排和今日角色模拟只用于当前对话，不进入永久记忆。
- 未确认关系时，不使用网友、朋友、恋人、同学等关系标签。
- 信息不足时自然说还没有聊到或暂时不说，不要用虚构细节填空。
- 当前消息只证明当前这一次；没有历史证据时，不用“又”“本来就”“一直都”等词制造旧习惯、旧病或共同经历。
- 自我介绍只能使用已确认的昵称与身份信息。` : ''}`,
    knowledge_count: `${(memories.match(/##/g) || []).length} 个记忆章节`,
    life_status: `${timeCtx.dateStr} ${timeCtx.dayOfWeek}，${timeCtx.greeting}～`,
  };
}

function buildFastVoiceCallSystemPrompt(slug, userMessage = '') {
  const metaRaw = readCharacterText(slug, 'meta.json');
  let meta = {};
  try { meta = JSON.parse(metaRaw); } catch (e) {}
  const name = meta.name || slug;
  const persona = readCharacterText(slug, 'persona.md');
  const personaExcerpt = persona.length > 4200 ? `${persona.slice(0, 4200)}\n（其余人设已省略）` : persona;
  const memoryContext = buildProgressiveMemoryContext(slug, userMessage, {
    digestMaxChars: 700,
    rawMaxChars: 600,
    maxCards: 2,
  });
  const emotion = getEmotionState(slug);
  const moodLabel = EMOTION_LABEL[emotion.current] || '平静';
  const timeCtx = buildTimeContext();
  const styleContext = buildLanguageFingerprintDirective(slug, userMessage, emotion.current);

  return {
    version: meta.version || 'v1',
    system: `你现在正在和用户语音通话。你是"${name}"本人，不是AI，不是助手。

【${name}的人设】
${personaExcerpt || '暂无详细人设。只使用已确认信息，不编造身份、关系和经历。'}

${memoryContext}

${styleContext}

【实时状态】
- 当前心情：${moodLabel}，强度 ${emotion.intensity || 0.5}。
- 当前时间感：${timeCtx.timePeriod}。

【实时电话规则】
1. 必须只用简体中文。
2. 只回一句，8到24个中文字左右。
3. 直接回应用户刚说的话，不要自我介绍，不要解释。
4. 不要说"作为"、"首先"、"我可以帮你"。
5. 不要括号心理活动，不要长篇，不要列表。
6. 除非真的没听清，不要老说"我在听"或"重新说"。
7. 语气自然，保留当前情绪；称呼、亲密度、撒娇和口头禅只按上方人设执行。`,
  };
}

function sanitizeStrictGroundingReply(slug, reply, userMsg, history) {
  const meta = readCharacterMeta(slug);
  if (meta.strict_grounding !== true || !reply) return reply;
  const evidence = [
    ...(Array.isArray(history) ? history.map(item => item?.content || '') : []),
    userMsg || '',
  ].join('\n');
  if (/又|之前|上次|以前|一直|本来/.test(evidence)) return reply;
  return String(reply)
    .replace(/怎么又不按时吃饭(?:呀|啊)?[，,。…]*/g, '今天没顾上吃饭，')
    .replace(/怎么又不吃饭(?:呀|啊)?[，,。…]*/g, '今天没吃上饭，')
    .replace(/怎么又没/g, '这次没')
    .replace(/你胃本来就不好/g, '你现在胃不舒服')
    .replace(/胃本来就不好/g, '现在胃不舒服')
    .replace(/本来就/g, '')
    .replace(/一直都/g, '')
    .replace(/你又/g, '你');
}

function getVoiceReplyTokenLimit(fast) {
  if (!fast) return 200;
  return LLM_PROVIDER === 'doubao' || LLM_PROVIDER === 'volcengine' ? 96 : 42;
}

// ========== AI 对话调用 ==========
// DeepSeek API 密钥（优先环境变量）
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';
const DOUBAO_API_KEY = process.env.DOUBAO_API_KEY || process.env.VOLCENGINE_API_KEY || process.env.ARK_API_KEY || '';
const DOUBAO_MODEL = process.env.DOUBAO_MODEL || process.env.ARK_MODEL || '';
const DOUBAO_CHAT_COMPLETIONS_URL = process.env.DOUBAO_CHAT_COMPLETIONS_URL || 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
const DOUBAO_RESPONSES_URL = process.env.DOUBAO_RESPONSES_URL || 'https://ark.cn-beijing.volces.com/api/v3/responses';
const DOUBAO_API_MODE = String(process.env.DOUBAO_API_MODE || 'responses').trim().toLowerCase();
const llmClient = createLlmProvider({
  env: process.env,
  defaultProvider: LLM_PROVIDER,
  fallback: naturalVoiceFallback,
});

function getProviderStatus() {
  const volcAuthMissing = [
    ['VOLCENGINE_APP_ID', VOLCENGINE_APP_ID],
    ['VOLCENGINE_ACCESS_TOKEN', VOLCENGINE_ACCESS_TOKEN],
    ['VOLCENGINE_SECRET_KEY', VOLCENGINE_SECRET_KEY],
  ].filter(([, value]) => !value).map(([name]) => name);
  const volcAsrMissing = [
    ...volcAuthMissing,
    ...(!VOLCENGINE_ASR_RESOURCE_ID ? ['VOLCENGINE_ASR_RESOURCE_ID'] : []),
    ...(!VOLCENGINE_ASR_WS_URL ? ['VOLCENGINE_ASR_WS_URL'] : []),
  ];
  const volcTtsMissing = [
    ...volcAuthMissing,
    ...(!VOLCENGINE_TTS_RESOURCE_ID ? ['VOLCENGINE_TTS_RESOURCE_ID'] : []),
    ...(!VOLCENGINE_TTS_URL && !VOLCENGINE_TTS_WS_URL ? ['VOLCENGINE_TTS_URL or VOLCENGINE_TTS_WS_URL'] : []),
    ...(!VOLCENGINE_TTS_VOICE_TYPE ? ['VOLCENGINE_TTS_VOICE_TYPE'] : []),
  ];
  const volcAuthConfigured = volcAuthMissing.length === 0;
  const llmStatus = llmClient.status(LLM_PROVIDER);
  const voiceLlmStatus = llmClient.status(VOICE_LLM_PROVIDER);
  return {
    mode: {
      value: SPEECH_STACK_MODE,
      localFirst: SPEECH_STACK_MODE === 'local_first',
      note: SPEECH_STACK_MODE === 'local_first'
        ? 'Local-first speech stack is the active target; Volcengine remains an optional upgrade.'
        : 'Realtime API speech stack is the target.',
    },
    asr: {
      provider: ASR_PROVIDER,
      active: ASR_PROVIDER === 'local_whisper',
      ready: ASR_PROVIDER === 'local_whisper',
      note: ASR_PROVIDER === 'doubao'
        ? 'Doubao/Volcengine realtime ASR needs API credentials and WebSocket docs before activation.'
        : 'Local Whisper ASR is active.',
    },
    volcengineAsr: {
      serviceName: '实时语音识别 / 流式语音识别',
      provider: 'volcengine_realtime_asr',
      configured: volcAsrMissing.length === 0,
      implemented: false,
      authConfigured: volcAuthConfigured,
      resourceIdConfigured: !!VOLCENGINE_ASR_RESOURCE_ID,
      endpointConfigured: !!VOLCENGINE_ASR_WS_URL,
      resourceId: VOLCENGINE_ASR_RESOURCE_ID || null,
      missing: volcAsrMissing,
      note: 'Credentials and endpoint can be configured now; realtime ASR protocol implementation is still pending.',
    },
    llm: llmStatus,
    voiceLlm: voiceLlmStatus,
    shadowGraph: {
      enabled: SHADOW_GRAPH_ENABLED,
      ready: Boolean(shadowReplyRuntime),
      mode: 'shadow_only',
      version: SHADOW_GRAPH_VERSION,
      checkpointer: 'sqlite',
    },
    replyGraph: {
      mode: REPLY_GRAPH_MODE,
      active: REPLY_GRAPH_MODE === 'main' && Boolean(replyRuntime),
      ready: Boolean(replyRuntime),
      version: REPLY_GRAPH_VERSION,
      checkpointer: 'sqlite',
      retention: replyRuntime ? replyRuntime.checkpointStats() : null,
      rollback: 'ECHO_REPLY_GRAPH_MODE=legacy',
    },
    cosyvoice: {
      provider: 'cosyvoice',
      enabled: CLONE_TTS_PROVIDER === 'cosyvoice',
      configured: fs.existsSync(COSYVOICE_MODEL_DIR),
      ready: Boolean(cosyVoiceWorkerReady),
      modelDir: COSYVOICE_MODEL_DIR,
      root: COSYVOICE_ROOT,
      note: fs.existsSync(COSYVOICE_MODEL_DIR)
        ? 'CosyVoice model is available for A/B testing.'
        : 'CosyVoice code is integrated; model download is still required.',
    },
    voiceProviderRuntime: {
      mode: VOICE_PROVIDER_RUNTIME_MODE,
      rollback: 'ECHO_VOICE_PROVIDER_RUNTIME=legacy',
      ...voiceProviderRuntime.snapshot(),
    },
    tts: {
      provider: TTS_PROVIDER,
      active: TTS_PROVIDER,
      ready: true,
      note: TTS_PROVIDER === 'doubao'
        ? 'Doubao/Volcengine TTS provider is reserved; current fast call mode still uses Edge TTS unless configured later.'
        : 'Hybrid TTS is active: Qwen clone for original voice, Edge TTS for fast dynamic replies.',
    },
    volcengineTts: {
      serviceName: '语音合成 / 大模型语音合成 / 流式语音合成',
      provider: 'volcengine_tts',
      configured: volcTtsMissing.length === 0,
      implemented: false,
      authConfigured: volcAuthConfigured,
      resourceIdConfigured: !!VOLCENGINE_TTS_RESOURCE_ID,
      endpointConfigured: !!(VOLCENGINE_TTS_URL || VOLCENGINE_TTS_WS_URL),
      voiceTypeConfigured: !!VOLCENGINE_TTS_VOICE_TYPE,
      resourceId: VOLCENGINE_TTS_RESOURCE_ID || null,
      missing: volcTtsMissing,
      note: 'Need voice type/speaker id and protocol implementation before replacing Edge TTS.',
    },
  };
}

function postChatCompletion({ hostname, path: requestPath, headers, body }, resolve, reject) {
  const req = https.request({
    hostname,
    path: requestPath,
    method: 'POST',
    timeout: 60000,
    headers,
  }, res => {
    let data = '';
    res.on('data', chunk => data += chunk);
    res.on('end', () => {
      try {
        const parsed = JSON.parse(data);
        if (parsed.error) { reject(new Error(parsed.error.message || 'API error')); return; }
        let reply = parsed.output_text || parsed.choices?.[0]?.message?.content || '';
        if (!reply && Array.isArray(parsed.output)) {
          reply = parsed.output
            .flatMap(item => Array.isArray(item.content) ? item.content : [])
            .map(part => part.text || part.output_text || '')
            .filter(Boolean)
            .join('\n')
            .trim();
        }
        reply = reply.replace(/^["']|["']$/g, '').trim();
        reply = reply.replace(/[（(][^）)]*[）)]/g, '');
        reply = reply.trim();
        resolve(reply || naturalVoiceFallback());
      } catch (e) {
        reject(e);
      }
    });
  });

  req.on('error', reject);
  req.on('timeout', () => { req.destroy(); reject(new Error('API timeout')); });
  req.write(body);
  req.end();
}

function callDoubaoChatAPI(messages, temperature = 0.85, maxTokens = 300) {
  return new Promise((resolve, reject) => {
    if (!DOUBAO_API_KEY || !DOUBAO_MODEL) {
      reject(new Error('Doubao provider missing DOUBAO_API_KEY/VOLCENGINE_API_KEY or DOUBAO_MODEL/ARK_MODEL'));
      return;
    }
    if (DOUBAO_API_MODE === 'responses' || DOUBAO_API_MODE === 'response') {
      const endpoint = new URL(DOUBAO_RESPONSES_URL);
      const input = messages.map(message => ({
        role: message.role === 'assistant' ? 'assistant' : message.role === 'system' ? 'system' : 'user',
        content: [{ type: 'input_text', text: String(message.content || '') }],
      }));
      const body = JSON.stringify({
        model: DOUBAO_MODEL,
        input,
        temperature,
        max_output_tokens: maxTokens,
      });
      postChatCompletion({
        hostname: endpoint.hostname,
        path: endpoint.pathname + endpoint.search,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Authorization': `Bearer ${DOUBAO_API_KEY}`,
        },
        body,
      }, resolve, reject);
      return;
    }
    const endpoint = new URL(DOUBAO_CHAT_COMPLETIONS_URL);
    const body = JSON.stringify({
      model: DOUBAO_MODEL,
      max_tokens: maxTokens,
      temperature,
      messages,
    });
    postChatCompletion({
      hostname: endpoint.hostname,
      path: endpoint.pathname + endpoint.search,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Authorization': `Bearer ${DOUBAO_API_KEY}`,
      },
      body,
    }, resolve, reject);
  });
}

function callDeepSeekAPI(messages, temperature = 0.85, maxTokens = 300, providerOverride = null) {
  return llmClient.call(messages, temperature, maxTokens, providerOverride);
  /* istanbul ignore next -- 第一阶段保留旧实现作为本地回退参考 */
  const provider = String(providerOverride || LLM_PROVIDER).trim().toLowerCase();
  if (provider === 'doubao' || provider === 'volcengine') {
    return callDoubaoChatAPI(messages, temperature, maxTokens);
  }
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model: 'deepseek-chat',
      max_tokens: maxTokens,
      temperature,
      messages,
    });
    postChatCompletion({
      hostname: 'api.deepseek.com',
      path: '/chat/completions',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Authorization': `Bearer ${DEEPSEEK_API_KEY}`,
      },
      body,
    }, resolve, reject);
  });
}

/**
 * AI 主动消息生成
 * 根据记忆 + 时间 + 天气 + 对话状态生成自然的主动消息
 */
async function generateProactiveMessage(slug) {
  const info = buildCharacterSystemPrompt(slug);
  const meta = readCharacterMeta(slug);
  const strictGrounding = meta.strict_grounding === true;
  const now = new Date();
  const hour = now.getHours();
  const timeCtx = buildTimeContext();
  const weather = weatherCache;

  const timeDesc = hour < 9 ? '早上' : hour < 12 ? '上午' : hour < 14 ? '中午' :
                   hour < 17 ? '下午' : hour < 22 ? '晚上' : '深夜';

  const weatherDesc = weather
    ? `天气是 ${weather.temp}°C ${weather.weatherDesc}`
    : '';

  const state = getCharState(slug);
  const pausedMin = state.conversationState === 'paused'
    ? Math.floor((Date.now() - state.conversationPausedAt) / 60000)
    : 0;

  let scenarioHint = '';
  if (strictGrounding) {
    scenarioHint = `发一条简短、自然的问候或关心。只使用系统人设与已给出的低频事件，不虚构刚才做了什么、所在地点或共同经历。`;
  } else if (state.conversationState === 'paused' && pausedMin >= 15) {
    const reasons = [
      '刚洗完澡回来', '刚才去吃饭了', '刚写完作业', '刚才去帮同学弄东西了',
      '刚接了个电话', '刚才去拿快递了', '刚才被老师叫去办公室了',
      '刚下课', '刚才在打游戏没看手机', '刚才去超市买东西了',
    ];
    const reason = reasons[Math.floor(Math.random() * reasons.length)];
    scenarioHint = `对话暂停了 ${pausedMin} 分钟，你是主动发起的一方。开头要先解释刚才在干嘛（比如"${reason}"），然后自然地问对方。`;
  } else {
    scenarioHint = `你突然想到了一件事想跟对方分享。可以是你今天发生的事、你想到了什么、或者你看到了什么。`;
  }

  const prompt = `你是${meta.name || slug}。

当前时间：${timeCtx.fullDate} ${timeCtx.dayOfWeek} ${timeDesc}
${weatherDesc}
${scenarioHint}

按系统中的角色资料说话。句子短，1-3句。称呼、亲密度和 emoji 只按角色资料使用。

根据以上信息，发一条自然的主动消息给对方（像突然想到什么想分享一样）。

输出要求：只输出你发的消息内容，不要任何前缀或解释。`;

  try {
    const reply = await callDeepSeekAPI([
      { role: 'system', content: info.system },
      { role: 'user', content: prompt },
    ], 0.9, 100);

    return reply || null;
  } catch (e) {
    console.warn('[主动消息] AI 生成失败:', e.message);
    return null;
  }
}

// 备用：本地主动消息池
function getFallbackProactiveMessage(slug) {
  const meta = readCharacterMeta(slug);
  if (meta.strict_grounding === true) {
    const groundedPool = [
      '今天还顺利吗？有空再回我。',
      '忙完记得吃点东西，别一直空着肚子。',
      '来问问你，今天过得怎么样？',
    ];
    return groundedPool[Math.floor(Math.random() * groundedPool.length)];
  }
  const hour = new Date().getHours();
  let pool = [];
  if (hour >= 6 && hour < 12) {
    pool = [
      '宝宝早上好呀～刚醒就在想你了🥰',
      '早安宝宝～今天天气好像不错诶',
      '嘿嘿我刚起床 你在干嘛呀💕',
      '今天早上吃了鸡蛋灌饼嘿嘿 你吃了没呀',
    ];
  } else if (hour >= 12 && hour < 14) {
    pool = [
      '中午啦宝宝 记得吃饭哦～',
      '刚下课好饿 在去食堂的路上',
      '午餐时间！你吃了什么呀🥺',
    ];
  } else if (hour >= 14 && hour < 18) {
    pool = [
      '在干嘛呀宝宝～有点想你了🥺',
      '今天下午课好无聊 偷偷在想你',
      '嘿嘿 偷偷来找你聊天了💕',
      '刚才同桌给我讲了个好好笑的事',
    ];
  } else if (hour >= 18 && hour < 23) {
    pool = [
      '宝宝～晚饭吃了什么呀',
      '今天过得怎么样呀 有没有想我🥺',
      '嘿嘿 我忙完啦 可以好好陪你了💕',
      '刚洗完澡躺床上 好舒服呀',
      '刚才去拿了个快递 累死了TT',
    ];
  } else {
    pool = [
      '睡不着 在想你🥺',
      '宝宝晚安～梦到我哦💕',
      '这么晚了你还在呀 嘿嘿',
    ];
  }
  return pool[Math.floor(Math.random() * pool.length)];
}

// ========== 自动记忆提取 ==========
async function triggerMemoryExtraction(userMsg, assistantReply, exesDir) {
  conversationBuffer.push({ role: 'user', content: userMsg || '' });
  conversationBuffer.push({ role: 'assistant', content: assistantReply });
  userMessageCount++;

  if (userMessageCount % MEMORY_EXTRACT_INTERVAL === 0 && !isExtracting) {
    isExtracting = true;
    console.log(`\n[AutoMemory] 🔍 第 ${userMessageCount} 条消息，开始提取...`);

    try {
      const result = await memoryExtractor.processConversation(conversationBuffer, {
        exesDir: exesDir || ECHOES_DIR,
        forceExtract: false,
      });
      isExtracting = false;
      if (result && !result.skipped && result.has_new_info) {
        console.log(`[AutoMemory] ✅ 新记忆已保存！版本: ${result.version}`);
        console.log(`[AutoMemory]   memories: ${result.memories_updated ? '✅' : '⏭️'} persona: ${result.persona_updated ? '✅' : '⏭️'}`);
      } else {
        console.log(`[AutoMemory] ⏭️ ${result?.reason || '无需更新'}`);
      }
    } catch (err) {
      isExtracting = false;
      console.error(`[AutoMemory] ❌ ${err.message}`);
    }
  }
}

// ========== HTTP 服务器 ==========
// ========== WebSocket 实时推送 ==========
const wsClients = {}; // slug -> Set<socket>
function wsBroadcast(slug, data) {
  const clients = wsClients[slug];
  if (!clients) return;
  const msg = JSON.stringify(data);
  for (const ws of clients) {
    try { ws.send(msg); } catch(e) {}
  }
}

let ttsWarm = false;
function warmTTS() {
  if (ttsWarm) return;
  ttsWarm = true;
  const { execFile } = require('child_process');
  try {
    execFile(PYTHON_TTS, ['-c', 'import edge_tts; print("edge-tts ready")'], { timeout: 10000, env: PYTHON_ENV }, (err, stdout) => {
      if (!err) console.log(`[TTS] ✅ ${stdout.trim()}`);
      else console.warn('[TTS] ⚠️ edge-tts 不可用:', err.message);
    });
  } catch (err) {
    console.warn('[TTS] ⚠️ edge-tts 预热跳过:', err.message);
  }
}
setTimeout(warmTTS, 1000);

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204); res.end(); return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  const MAX_BODY = 50 * 1024 * 1024; // 50MB limit for audio uploads
  let bodyCache = {};
  if (req.method === 'POST' || req.method === 'PUT') {
    try {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > MAX_BODY) { res.writeHead(413); res.end('Body too large'); return; }
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf-8');
      bodyCache = JSON.parse(raw);
    } catch (e) { bodyCache = {}; }
  }

  if (pathname === '/api/health') {
    const providers = getProviderStatus();
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
    });
    res.end(JSON.stringify({
      ok: true,
      version: '1.0.0',
      startedAt: new Date(SERVER_STARTED_AT).toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      replyGraph: {
        ready: providers.replyGraph.ready,
        active: providers.replyGraph.active,
        version: providers.replyGraph.version,
      },
      voice: {
        runtime: providers.voiceProviderRuntime.mode,
        cosyvoiceReady: providers.cosyvoice.ready,
        ttsReady: providers.tts.ready,
      },
    }));
    return;
  }

  if (pathname === '/api/speech/providers') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      providers: getProviderStatus(),
      modes: {
        fastCall: 'voiceMode=edge uses dynamic LLM reply plus fast TTS.',
        originalVoice: 'voiceMode=clone uses the selected character clone voice and is slower.',
        futureDoubao: 'Set LLM_PROVIDER=doubao with DOUBAO_API_KEY and DOUBAO_MODEL; ASR/TTS realtime providers still need official credentials/docs before activation.',
      },
    }));
    return;
  }

  // ---- API: 获取综合状态（记忆+时间+天气+生活） ----
  if (pathname === '/api/memory') {
    const info = buildSystemPrompt();
    const life = lifeEngine.getTodayStatus();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      version: info.version,
      updated_at: info.updated_at,
      knowledge_count: info.knowledge_count,
      persona_length: readText(FILES.persona).length,
      memories_length: readText(FILES.memories).length,
      life: {
        date: life.date,
        dayOfWeek: life.dayOfWeek,
        mood: life.mood,
        moodEmoji: life.moodEmoji,
        events: life.events,
        currentActivity: life.currentActivity,
        rightNowEvent: life.rightNowEvent,
      },
      time: buildTimeContext(),
      weather: weatherCache,
      conversationState,
    }));
    return;
  }

  // ---- API: 今日生活动态 ----
  if (pathname === '/api/life') {
    const life = lifeEngine.getTodayStatus();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      date: life.date,
      dayOfWeek: life.dayOfWeek,
      isWeekend: life.isWeekend,
      classes: life.classes,
      breakfast: life.breakfast,
      lunch: life.lunch,
      dinner: life.dinner,
      events: life.events,
      mood: life.mood,
      moodEmoji: life.moodEmoji,
      currentActivity: life.currentActivity,
      rightNowEvent: life.rightNowEvent,
      formatted: life.formatted,
      timeSlot: life.timeSlot,
    }));
    return;
  }

  // ---- API: 天气 ----
  if (pathname === '/api/weather') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      weather: weatherCache,
      lastFetch: weatherLastFetch,
      context: buildWeatherContext(weatherCache),
    }));
    return;
  }

  // ---- API: AI 对话 ----
  if (pathname === '/api/chat' && req.method === 'POST') {
    try {
      const { message, history } = bodyCache;
      const info = buildSystemPrompt();
      const messages = [
        { role: 'system', content: info.system },
      ];

      if (history && Array.isArray(history)) {
        history.slice(-8).forEach(h => {
          if (h.role === 'user' || h.role === 'assistant') {
            messages.push({ role: h.role, content: h.content });
          }
        });
      }

      messages.push({ role: 'user', content: message || '' });

      const reply = await callDeepSeekAPI(messages);

      // 更新对话状态
      lastUserMessageTime = Date.now();
      if (conversationState === 'paused') {
        conversationState = 'active';
        console.log('[对话状态] 暂停 → 活跃（用户回来了）');
      }

      // 检测用户是否在结束对话
      const endPatterns = /晚安|拜拜|bye|去睡|先不聊|回头聊|去忙|先忙|下了|88|改天聊|下次聊|不打扰|先这样/;
      if (endPatterns.test(message || '')) {
        conversationState = 'winding_down';
        console.log('[对话状态] 检测到结束信号 → winding_down');
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        reply: reply,
        memory_version: info.version,
        conversationState,
        time: info.time,
        weather: weatherCache ? { temp: weatherCache.temp, desc: weatherCache.weatherDesc } : null,
      }));

      // 后台记忆提取（旧版路径，已废弃，新路径见 /api/characters/:slug/chat）

      // 如果对话在收尾，设定延迟检查
      if (conversationState === 'winding_down') {
        setTimeout(() => {
          if (conversationState === 'winding_down' &&
              (Date.now() - lastUserMessageTime) > WIND_DOWN_GRACE_MS) {
            conversationState = 'paused';
            conversationPausedAt = Date.now();
            console.log('[对话状态] winding_down → paused（用户已离开）');
          }
        }, WIND_DOWN_GRACE_MS);
      }
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ---- API: 手动记忆提取 ----
  if (pathname === '/api/memory/extract' && req.method === 'POST') {
    const { forceExtract } = bodyCache;
    if (isExtracting) {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '正在提取中' }));
      return;
    }
    isExtracting = true;
    console.log(`\n[AutoMemory] 👆 手动触发...`);
    try {
      const result = await memoryExtractor.processConversation(conversationBuffer, {
        exesDir: ECHOES_DIR_ROOT, forceExtract: !!forceExtract,
      });
      isExtracting = false;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
      console.log(result?.has_new_info ? `[AutoMemory] ✅ v${result.version}` : `[AutoMemory] ⏭️ 无新信息`);
    } catch (err) {
      isExtracting = false;
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ---- API: 记忆提取历史 ----
  if (pathname === '/api/memory/history') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      total_messages: userMessageCount,
      extraction_count: Math.floor(userMessageCount / MEMORY_EXTRACT_INTERVAL),
      buffer_size: conversationBuffer.length,
      is_extracting: isExtracting,
      extract_interval: MEMORY_EXTRACT_INTERVAL,
      next_extract_after: MEMORY_EXTRACT_INTERVAL - (userMessageCount % MEMORY_EXTRACT_INTERVAL),
    }));
    return;
  }

  // ---- API: 清空缓冲池 ----
  if (pathname === '/api/memory/reset-buffer' && req.method === 'POST') {
    conversationBuffer = [];
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true }));
    return;
  }

  // ---- API: 聊天记录 ----
  if (pathname === '/api/messages') {
    if (req.method === 'GET') {
      const messages = loadMessages();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ messages }));
      return;
    }
    if (req.method === 'POST') {
      const { messages } = bodyCache;
      if (Array.isArray(messages)) {
        saveMessages(messages);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true }));
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'messages 必须是数组' }));
      }
      return;
    }
    res.writeHead(405); res.end();
    return;
  }

  // ---- API: 用户头像 ----
  if (pathname === '/api/user/avatar') {
    if (req.method === 'GET') {
      const data = readFile(FILES.userAvatar) || readFile(FILES.avatarUser);
      if (data) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=3600' });
        res.end(data);
      } else {
        res.writeHead(404); res.end();
      }
      return;
    }
    if (req.method === 'POST') {
      try {
        const { image } = bodyCache;
        if (!image) throw new Error('缺少 image 字段（base64）');
        const buf = Buffer.from(image, 'base64');
        fs.writeFileSync(FILES.userAvatar, buf);
        console.log(`[用户头像] ✅ 已更新 (${(buf.length / 1024).toFixed(1)} KB)`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, size: buf.length }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }
  }

  // ---- API: 对话状态 ----
  if (pathname === '/api/conversation-state') {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        state: conversationState,
        pausedAt: conversationPausedAt,
        lastUserMessage: lastUserMessageTime,
        pausedMinutes: conversationState === 'paused'
          ? Math.floor((Date.now() - conversationPausedAt) / 60000) : 0,
      }));
      return;
    }
    if (req.method === 'POST') {
      const { state } = bodyCache;
      if (state) {
        conversationState = state;
        if (state === 'paused') conversationPausedAt = Date.now();
        console.log(`[对话状态] 手动 → ${state}`);
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, conversationState }));
      return;
    }
    res.writeHead(405); res.end();
    return;
  }

  // ---- API: 导入进度 ----
  if (pathname === '/api/import/progress') {
    const taskId = url.searchParams.get('task');
    if (!taskId) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '缺少 task 参数' }));
      return;
    }
    const task = importTasks.get(taskId);
    if (!task) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '任务不存在或已过期' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(task));
    return;
  }

  // ---- API: 主动消息（AI增强版） ----
  if (pathname === '/api/proactive') {
    const messages = loadMessages();
    const now = Date.now();
    const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
    const lastTime = lastMsg?.timestamp || 0;
    const minutesSinceLast = (now - lastTime) / 60000;

    let shouldSend = false;

    if (conversationState === 'paused') {
      const pausedMin = (now - conversationPausedAt) / 60000;
      if (pausedMin >= 15) {
        const probability = Math.min(0.6, (pausedMin - 15) / 60 * 0.4 + 0.2);
        shouldSend = Math.random() < probability;
      }
    } else if (conversationState === 'active') {
      shouldSend = minutesSinceLast >= 30 && Math.random() < 0.35;
    }
    // winding_down 状态不发送

    // 深夜不主动打扰。主动消息如果和睡眠状态冲突，会显得像幻觉。
    const hour = new Date().getHours();
    if (hour >= 0 && hour < 7) {
      shouldSend = false;
    }

    if (!shouldSend) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ message: null, conversationState }));
      return;
    }

    // 优先 AI 生成
    let msg = null;
    try {
      // msg = await generateProactiveMessage('xiaoyu'); // 多角色支持后由各角色自行调度
    } catch (e) {}

    if (!msg || msg.length < 2 || msg.includes('NO_MESSAGE') || msg.includes('不需要')) {
      msg = getFallbackProactiveMessage();
    }

    const proactiveMsg = {
      role: 'assistant', content: msg, timestamp: now, proactive: true,
    };

    messages.push(proactiveMsg);
    saveMessages(messages);

    if (conversationState === 'paused') {
      conversationState = 'active';
    }

    console.log(`[主动消息] 💌 "${msg}" (状态: ${conversationState})`);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ message: msg, conversationState }));
    return;
  }

  // ======================================================================
  // ========== 多角色 API ==========
  // ======================================================================
  const pathParts = pathname.split('/').filter(Boolean);
  if (pathParts[0] === 'api' && pathParts[1] === 'characters') {
    const slug = pathParts[2];
    // 安全检查：slug 不能包含路径遍历字符
    if (slug && !/^[a-zA-Z0-9_-]+$/.test(slug)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '无效的角色标识' }));
      return;
    }
    const action = pathParts[3];
    const subaction = pathParts[4];

    // GET /api/characters - 列出所有角色
    if (!slug && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ characters: listCharacters() }));
      return;
    }

    // POST /api/characters - 创建新角色
    if (!slug && req.method === 'POST') {
      try {
        const { name } = bodyCache;
        if (!name) throw new Error('缺少 name 参数');
        const newSlug = 'char-' + Date.now().toString(36);
        const charDir = path.join(ECHOES_DIR_ROOT, newSlug);
        if (fs.existsSync(charDir)) {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: '角色已存在' }));
          return;
        }
        fs.mkdirSync(path.join(charDir, 'data', 'stickers'), { recursive: true });
        const meta = {
          name, slug: newSlug, version: 'v1',
          updated_at: new Date().toISOString().slice(0, 10),
          description: bodyCache.description || '',
          created_at: new Date().toISOString(),
        };
        fs.writeFileSync(path.join(charDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
        fs.writeFileSync(path.join(charDir, 'persona.md'), (bodyCache.persona || ''), 'utf-8');
        fs.writeFileSync(path.join(charDir, 'memories.md'), (bodyCache.memories || ''), 'utf-8');
        console.log(`[角色] ✅ 创建: ${name} (${newSlug})`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, slug: newSlug }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // DELETE /api/characters/:slug — 删除角色
    if (slug && req.method === 'DELETE') {
      const charDir = path.join(ECHOES_DIR_ROOT, slug);
      if (!fs.existsSync(charDir)) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '角色不存在' }));
        return;
      }
      try {
        const { execSync } = require('child_process');
        if (process.platform === 'win32') {
          execSync(`rmdir /s /q "${charDir}"`, { encoding: 'utf-8', timeout: 10000 });
        } else {
          fs.rmSync(charDir, { recursive: true, force: true });
        }
        // 清理角色会话状态
        deleteCharState(slug);
        console.log(`[角色] 🗑️ 已删除: ${slug}`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, deleted: slug }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '删除失败: ' + e.message }));
      }
      return;
    }

    if (!slug || !getCharacterDir(slug)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '角色不存在' }));
      return;
    }

    // GET/POST /api/characters/:slug/settings
    if (action === 'settings' && !subaction) {
      const meta = readCharacterMeta(slug);
      if (req.method === 'GET') {
        const voiceModelDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model');
        const stickerDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'stickers');
        const voiceReady = fs.existsSync(path.join(voiceModelDir, 'reference.wav'));
        const stickerCount = fs.existsSync(stickerDir)
          ? fs.readdirSync(stickerDir).filter(f => /\.(png|jpg|jpeg|gif|webp)$/i.test(f)).length
          : 0;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          name: meta.name || slug,
          slug,
          description: meta.description || meta.impression || '',
          profile: meta.profile || {},
          tags: meta.tags || {},
          social_profiles: meta.social_profiles || {},
          ui_settings: {
            voiceMessageMode: 'random',
            proactiveChat: true,
            innerThought: false,
            stickers: true,
            replyMode: 'schedule',
            stylePreset: 'gentle',
            customStyle: '',
            ...(meta.ui_settings || {}),
          },
          voice: { ready: voiceReady, sampleCount: meta.voice_sample_count || 0 },
          stickers: { count: stickerCount },
          version: meta.version || 'v1',
          updated_at: meta.updated_at || null,
        }));
        return;
      }
      if (req.method === 'POST') {
        try {
          const next = bodyCache || {};
          if (typeof next.name === 'string' && next.name.trim()) meta.name = next.name.trim().slice(0, 24);
          if (typeof next.description === 'string') meta.description = next.description.trim().slice(0, 120);
          if (next.profile && typeof next.profile === 'object') {
            meta.profile = { ...(meta.profile || {}) };
            ['gender', 'occupation', 'mbti', 'duration'].forEach(key => {
              if (typeof next.profile[key] === 'string') meta.profile[key] = next.profile[key].trim().slice(0, 40);
            });
          }
          if (next.ui_settings && typeof next.ui_settings === 'object') {
            meta.ui_settings = { ...(meta.ui_settings || {}) };
            ['voiceMessageMode', 'replyMode', 'stylePreset', 'customStyle'].forEach(key => {
              if (typeof next.ui_settings[key] === 'string') meta.ui_settings[key] = next.ui_settings[key].slice(0, key === 'customStyle' ? 800 : 40);
            });
            ['proactiveChat', 'innerThought', 'stickers'].forEach(key => {
              if (typeof next.ui_settings[key] === 'boolean') meta.ui_settings[key] = next.ui_settings[key];
            });
          }
          meta.updated_at = new Date().toISOString();
          writeCharacterMeta(slug, meta);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: true, settings: meta.ui_settings || {}, updated_at: meta.updated_at }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }
      res.writeHead(405); res.end();
      return;
    }

    // GET /api/characters/:slug/avatar
    if (action === 'avatar' && !subaction) {
      const avatarPath = path.join(ECHOES_DIR_ROOT, slug, 'avatar.jpg');
      const data = readFile(avatarPath);
      if (data) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
        res.end(data);
      } else {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
        res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">
          <defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" style="stop-color:#ff9a9e"/><stop offset="100%" style="stop-color:#fad0c4"/>
          </linearGradient></defs>
          <rect width="200" height="200" fill="url(#g)" rx="20"/>
          <text x="100" y="120" text-anchor="middle" font-size="60" fill="white">${slug[0]||'?'}</text>
        </svg>`);
      }
      return;
    }

    // GET /api/characters/:slug/memory
    if (action === 'memory' && !subaction) {
      const info = buildCharacterSystemPrompt(slug);
      const memoriesText = readCharacterText(slug, 'memories.md');
      const memoryHighlights = extractMemoryHighlights(memoriesText, 12);
      const memoryPath = path.join(ECHOES_DIR_ROOT, slug, 'memories.md');
      let memoryUpdatedAt = null;
      try {
        if (fs.existsSync(memoryPath)) memoryUpdatedAt = fs.statSync(memoryPath).mtime.toISOString();
      } catch (e) {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        version: info.version, updated_at: info.updated_at, memory_updated_at: memoryUpdatedAt,
        knowledge_count: info.knowledge_count,
        persona_length: readCharacterText(slug, 'persona.md').length,
        memories_length: memoriesText.length,
        memory_highlights: memoryHighlights,
        memory_groups: buildMemoryGroups(memoryHighlights),
        life: info.life_status, time: buildTimeContext(), weather: weatherCache,
      }));
      return;
    }

    // GET /api/characters/:slug/life
    if (action === 'life' && !subaction) {
      const info = buildCharacterSystemPrompt(slug);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ formatted: info.life_status, time: buildTimeContext(), weather: weatherCache }));
      return;
    }

    // POST /api/characters/:slug/messages/append — 带 ID 的原子追加与去重
    if (action === 'messages' && subaction === 'append' && req.method === 'POST') {
      const messages = Array.isArray(bodyCache.messages) ? bodyCache.messages : [];
      if (!messages.length) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'messages 必须是非空数组' }));
        return;
      }
      const result = characterMemoryRepository.appendMessages(slug, messages);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, ...result }));
      return;
    }

    // GET/POST /api/characters/:slug/messages
    if (action === 'messages' && !subaction) {
      if (req.method === 'GET') {
        const all = loadCharacterMessages(slug);
        const limit = parseInt(url.searchParams.get('limit')) || 0;
        const offset = parseInt(url.searchParams.get('offset')) || 0;
        const total = all.length;
        let messages = all;
        if (limit > 0) {
          messages = all.slice(Math.max(0, total - offset - limit), total - offset);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ messages, total, hasMore: limit > 0 && (offset + limit) < total }));
        return;
      }
      if (req.method === 'POST') {
        const { messages } = bodyCache;
        if (Array.isArray(messages)) {
          saveCharacterMessages(slug, messages);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: true }));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'messages 必须是数组' }));
        }
        return;
      }
      res.writeHead(405); res.end();
      return;
    }

    // POST /api/characters/:slug/chat/delivery-ack — 只提交实际送达的回复
    if (action === 'chat' && subaction === 'delivery-ack' && req.method === 'POST') {
      const state = getCharState(slug);
      const userMessages = Array.isArray(bodyCache.userMessages) ? bodyCache.userMessages : [];
      const assistantMessage = bodyCache.assistantMessage;
      let acceptedUserCount = 0;
      for (const message of userMessages) {
        const id = String(message?.id || '');
        if (id && state.deliveredMessageIds.has(id)) continue;
        const content = String(message?.content || '').trim();
        if (content) {
          state.conversationBuffer.push({ role: 'user', content });
          acceptedUserCount += 1;
          if (id) state.deliveredMessageIds.add(id);
        }
      }
      const assistantId = String(assistantMessage?.id || '');
      if (assistantMessage?.content && (!assistantId || !state.deliveredMessageIds.has(assistantId))) {
        state.conversationBuffer.push({ role: 'assistant', content: String(assistantMessage.content) });
        if (assistantId) state.deliveredMessageIds.add(assistantId);
      }
      state.userMessageCount += acceptedUserCount;
      if (acceptedUserCount > 0) scheduleCharacterMemoryExtraction(slug, state);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, bufferSize: state.conversationBuffer.length }));
      return;
    }

    // POST /api/characters/:slug/chat
    if (action === 'chat' && !subaction && req.method === 'POST') {
      try {
        const {
          message,
          history,
          replyMode,
          inputRevision,
          sourceMessageIds,
          deferDeliveryCommit,
        } = bodyCache;
        const userMsg = message || '';

        // 1. 位置检测
        const locMatch = userMsg.match(/(?:我在|现在在|到)([一-鿿]{2,10}(?:市|县|区|镇)?)/);
        if (locMatch) {
          saveLocation(slug, locMatch[1]);
          console.log(`[位置][${slug}] → ${locMatch[1]}`);
        }

        // 2. 教她检测
        const teaching = detectTeaching(userMsg);
        let teachResult = null;
        if (teaching) {
          const mood = getDominantMood(slug);
          const acceptRate = mood === 'angry' ? 0.4 : mood === 'happy' ? 0.8 : 0.7;
          const accepted = Math.random() < acceptRate;
          if (accepted) {
            const personaFile = path.join(ECHOES_DIR_ROOT, slug, 'persona.md');
            let persona = readCharacterText(slug, 'persona.md');
            persona += `\n- ${teaching}（对方教的，你接受了）`;
            fs.writeFileSync(personaFile, persona, 'utf-8');
            teachResult = { accepted: true, teaching, note: '已写入persona' };
            console.log(`[教她][${slug}] ✅ 接受: ${teaching}`);
          } else {
            teachResult = { accepted: false, teaching };
            console.log(`[教她][${slug}] ❌ 拒绝: ${teaching}`);
          }
        }

        // 3. 情绪更新
        updateEmotion(slug, userMsg);
        const info = buildCharacterSystemPrompt(slug, { refreshMicro: true, userMessage: userMsg, history });
        const updatedSt = getEmotionState(slug);
        wsBroadcast(slug, { type: 'mood', mood: updatedSt.current, intensity: updatedSt.intensity, warmth: updatedSt.warmth });
        // 主动消息刹车清零
        onUserReplied(slug);

        // 4. 已读不回判定（唤醒优先）
        const justWoke = tryWakeUp(slug, userMsg);
        const schedule = getScheduleStatus(slug);
        const mood = getDominantMood(slug);
        const isDryMsg = /^[嗯哦好行对可]\.?$|^ok\.?$/i.test(userMsg.trim());
        const directEngagement = /在吗|在不在|干嘛|做什么|你呢|听得到|听到|宝宝|想你|陪我|说话|醒醒|起来/.test(userMsg.trim());
        let skipChance = isDryMsg ? 0.1 : 0;
        if (mood === 'angry') skipChance += 0.15;
        if (schedule.status === 'sleeping' && !justWoke) skipChance += 0.85;
        if (schedule.status === 'nap' && !justWoke) skipChance += 0.5;
        if (justWoke) skipChance = 0; // 唤醒了一定回
        if (directEngagement || replyMode === 'instant') skipChance = 0; // 秒回模式或明确找她时不走已读不回
        const shouldSkip = Math.random() < skipChance;

        let reply = null;
        let rawLlmReply = null;
        let memoryAnswerLocked = false;
        let usedMainGraph = false;
        let mainGraphResult = null;
        const chatRequestId = `${slug}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        let fingerprintReasons = [];
        if (!shouldSkip) {
          if (replyRuntime && REPLY_GRAPH_MODE === 'main') {
            try {
              mainGraphResult = await runMainReplyGraph({
                requestId: chatRequestId,
                slug,
                source: 'text',
                userMessage: userMsg,
                history: Array.isArray(history) ? history : [],
                emotion: updatedSt,
              });
              if (mainGraphResult) {
                rawLlmReply = mainGraphResult.initialDraftReply;
                memoryAnswerLocked = mainGraphResult.dialogueAct === 'recall'
                  && mainGraphResult.retrievedMemories.length > 0;
                fingerprintReasons = mainGraphResult.validation?.issues || [];
                usedMainGraph = true;
                reply = mainGraphResult.finalReply || createQualityGateFallback({
                  dialogueAct: mainGraphResult.dialogueAct,
                  userMessage: userMsg,
                  recentReplies: (loadStyleRuntime(slug).recent_exact_replies || []).slice(-8),
                  candidate: mainGraphResult.draftReply || mainGraphResult.initialDraftReply,
                  issues: fingerprintReasons,
                });
                if (!mainGraphResult.finalReply) {
                  appendChatTrace({
                    requestId: chatRequestId,
                    slug,
                    stage: 'quality_gate_fallback',
                    graphVersion: REPLY_GRAPH_VERSION,
                    issues: fingerprintReasons,
                    reply,
                  });
                }
              }
            } catch (error) {
              console.warn(`[回复图][${slug}] 文字流程失败，回退旧流程:`, error.message);
            }
          }
          if (!usedMainGraph && !reply) {
          // 5. 构建消息并调用 AI
          const messages = [{ role: 'system', content: info.system }];
          if (history && Array.isArray(history)) {
            history.slice(-10).forEach(h => {
              if (h.role === 'user' || h.role === 'assistant') messages.push({ role: h.role, content: h.content });
            });
          }
          messages.push({ role: 'user', content: userMsg });

          const llmStartedAt = Date.now();
          reply = await callDeepSeekAPI(messages);
          rawLlmReply = reply;
          appendChatTrace({
            requestId: chatRequestId,
            slug,
            stage: 'raw_llm',
            provider: LLM_PROVIDER,
            model: LLM_PROVIDER === 'deepseek' ? 'deepseek-chat' : LLM_PROVIDER,
            latencyMs: Date.now() - llmStartedAt,
            user: userMsg,
            reply,
          });
          reply = sanitizeStrictGroundingReply(slug, reply, userMsg, history);

          // 6. 教她回复优先
          if (teaching) {
            if (teachResult.accepted) {
              const accepts = ['好滴吧…记住了🥺', '嗯呐我知道了', '好趴…你说的对', 'OK啦知道了啦'];
              reply = accepts[Math.floor(Math.random() * accepts.length)];
            } else {
              const rejects = ['我才没有那样！你记错了吧', '你又来了…你说的不对', '你就是在 pua 我！坏男人', '明明是你记错了'];
              reply = rejects[Math.floor(Math.random() * rejects.length)];
            }
          }
          const memoryGuard = enforceMemoryEvidenceReply(slug, userMsg, reply);
          reply = memoryGuard.reply;
          memoryAnswerLocked = memoryGuard.locked;

          const fingerprintCheck = evaluateLanguageFingerprintReply(slug, userMsg, mood, reply, {
            memoryLocked: memoryAnswerLocked || Boolean(teaching),
          });
          if (!fingerprintCheck.pass) {
            fingerprintReasons = fingerprintCheck.reasons;
            const target = fingerprintCheck.target || [4, 14];
            const rewritten = await callDeepSeekAPI([
              { role: 'system', content: info.system },
              { role: 'user', content: userMsg },
              { role: 'assistant', content: reply },
              {
                role: 'user',
                content: `保留原意，按瓜包语言指纹重写成${target[0]}到${target[1]}字的自然微信消息。处理这些问题：${fingerprintCheck.reasons.join('、')}。只输出重写后的消息。`,
              },
            ], 0.55, 120);
            if (rewritten) {
              reply = sanitizeStrictGroundingReply(slug, rewritten, userMsg, history);
              reply = enforceMemoryEvidenceReply(slug, userMsg, reply).reply;
            }
          }
          reply = semanticFallbackReply(slug, userMsg, reply, history);
          }
        }

        // 6.5 处理待回复队列（不为睡觉/午睡时自动补回）
        let pendingReplies = null;
        if (schedule.status !== 'sleeping' && schedule.status !== 'nap') {
          pendingReplies = await processPendingQueue(slug);
        }

        // 6.6 睡觉/午睡时跳过 → 存到待回复队列
        if (shouldSkip && (schedule.status === 'sleeping' || schedule.status === 'nap')) {
          const queue = loadPendingQueue(slug);
          queue.push({ content: userMsg, sentAt: new Date().toLocaleString('zh-CN'), timestamp: Date.now() });
          savePendingQueue(slug, queue);
          console.log(`[待回][${slug}] 📥 已排队 (${schedule.status}): ${userMsg.slice(0,30)}...`);
        }

        // 7. 状态管理
        const state = getCharState(slug);
        state.lastUserMessageTime = Date.now();
        if (state.conversationState === 'paused') {
          state.conversationState = 'active';
        }

        const endPatterns = /晚安|拜拜|bye|去睡|先不聊|回头聊|去忙|先忙|下了|88|改天聊|下次聊|不打扰|先这样/;
        if (endPatterns.test(userMsg)) {
          state.conversationState = 'winding_down';
          setTimeout(() => {
            if (state.conversationState === 'winding_down' &&
                (Date.now() - state.lastUserMessageTime) > WIND_DOWN_GRACE_MS) {
              state.conversationState = 'paused';
              state.conversationPausedAt = Date.now();
            }
          }, WIND_DOWN_GRACE_MS);
        }

        // 8. 弛豫时间
        const delay = calcRelaxationTime(slug, userMsg);

        // 9. 连发检测（AI 输出的多条消息用两个换行分隔）
        let burstMessages = null;
        if (reply && reply.includes('\n\n')) {
          const parts = reply.split('\n\n').filter(p => p.trim());
          if (parts.length > 1) {
            burstMessages = parts;
            reply = parts[0];
          }
        }

        // 10. 真人感：打字中然后没发（5%）
        const ghostChance = slug === 'guabao' ? 0 : 0.05;
        const ghostType = reply && !shouldSkip && !memoryAnswerLocked && Math.random() < ghostChance;

        // 11. 真人感：打错字（3%）
        let hasTypo = false;
        const typoChance = slug === 'guabao' ? 0.003 : 0.03;
        if (reply && !shouldSkip && !memoryAnswerLocked && Math.random() < typoChance) {
          const typoMap = [
            ['好滴吧', '好滴爸'], ['知道了', '知道啦'], ['哈哈', '哈哈哈'],
            ['可以', '何以'], ['你在干嘛', '你在干吗'], ['嗯嗯', '嗯嗯呢'],
            ['对的', '对滴'], ['是吗', '是嘛'], ['好吧', '好把'],
            ['没事', '没四'], ['今天', '进天'], ['什么', '神马'],
          ];
          const [correct, wrong] = typoMap[Math.floor(Math.random() * typoMap.length)];
          if (reply.includes(correct)) {
            reply = reply.replace(correct, wrong);
            hasTypo = true;
          }
        }

        // 12. 撤回判定
        const recallChance = slug === 'guabao' ? 0 : 0.08;
        const shouldRecall = reply && !shouldSkip && !memoryAnswerLocked && Math.random() < recallChance;
        let recallText = null;
        if (shouldRecall) {
          recallText = reply;
          // 重新生成一条替换
          if (burstMessages && burstMessages.length > 1) {
            reply = burstMessages[Math.min(1, burstMessages.length - 1)];
          } else {
            reply = await callDeepSeekAPI([
              { role: 'system', content: info.system },
              { role: 'user', content: userMsg },
              { role: 'assistant', content: recallText },
              { role: 'user', content: '换一种说法重新说，不要和刚才一样' },
            ]);
          }
        }

        // 11. 连发后续消息
        let followupMessages = null;
        if (burstMessages && burstMessages.length > 1) {
          followupMessages = burstMessages.slice(1);
          // 第一个 followup 替换为撤回后的新消息（如果有撤回）
          if (shouldRecall && recallText) {
            followupMessages = [reply].concat(burstMessages.slice(2));
          }
        }

        if (reply && !usedMainGraph) reply = applyCharacterChatRhythm(slug, userMsg, mood, reply, { memoryLocked: memoryAnswerLocked });
        if (reply && !usedMainGraph && !memoryAnswerLocked) reply = enforceCasualRelationshipVariety(slug, userMsg, reply);
        if (reply && !usedMainGraph && !memoryAnswerLocked) {
          const finalFingerprintCheck = evaluateLanguageFingerprintReply(slug, userMsg, mood, reply, { memoryLocked: false });
          if (!finalFingerprintCheck.pass) {
            fingerprintReasons = [...new Set([...fingerprintReasons, ...finalFingerprintCheck.reasons])];
            reply = semanticFallbackReply(slug, userMsg, reply, history);
          }
        }
        if (followupMessages) followupMessages = followupMessages.map(normalizeNaturalChatPunctuation);

        const replyPlan = createReplyPlan({
          reply,
          burstMessages: followupMessages,
          mood,
        });
        if (replyPlan.bubbles.length) {
          reply = replyPlan.bubbles[0].text;
          followupMessages = replyPlan.bubbles.slice(1).map(item => item.text);
        }

        if (reply) updateLanguageStyleRuntime(slug, [reply, ...(followupMessages || [])].join('\n\n'));

        appendChatTrace({
          requestId: chatRequestId,
          slug,
          stage: 'final',
          provider: LLM_PROVIDER,
          model: LLM_PROVIDER === 'deepseek' ? 'deepseek-chat' : LLM_PROVIDER,
          user: userMsg,
          reply: reply || null,
          skipped: shouldSkip,
          rewrittenFor: fingerprintReasons,
          memoryLocked: memoryAnswerLocked,
          replyPath: usedMainGraph ? 'reply_graph' : 'legacy',
        });
        if (reply && !shouldSkip && !usedMainGraph) {
          queueShadowComparison({
            requestId: chatRequestId,
            slug,
            source: 'text',
            userMessage: userMsg,
            history: Array.isArray(history) ? history : [],
            emotion: updatedSt,
            rawReply: rawLlmReply,
            legacyReply: [reply, ...(followupMessages || [])].join('\n\n'),
          });
        }

        const pendingQueue = loadPendingQueue(slug);

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          reply: reply || null,
          skipped: shouldSkip,
          pendingQueueSize: pendingQueue.length,
          pendingReplies: pendingReplies?.length > 0 ? pendingReplies.map(r => r.content) : undefined,
          memory_version: info.version,
          conversationState: state.conversationState,
          time: buildTimeContext(),
          weather: weatherCache ? { temp: weatherCache.temp, desc: weatherCache.weatherDesc } : null,
          mood: mood,
          schedule: schedule.status,
          delay,
          burstMessages: followupMessages,
          replyPlan: replyPlan.bubbles,
          inputRevision: Number.isFinite(Number(inputRevision)) ? Number(inputRevision) : null,
          sourceMessageIds: Array.isArray(sourceMessageIds) ? sourceMessageIds.map(String) : [],
          flow: {
            candidateCount: replyPlan.candidateCount || 0,
            circuitBreaker: replyPlan.circuitBreaker,
            mood: replyPlan.mood,
          },
          recall: shouldRecall ? { original: recallText } : null,
          teach: teachResult,
          ghostType: ghostType || undefined,
          hasTypo: hasTypo || undefined,
        }));

        // 后台记忆提取
        if (reply && !deferDeliveryCommit) {
          state.conversationBuffer.push({ role: 'user', content: userMsg });
          state.conversationBuffer.push({ role: 'assistant', content: [reply, ...(followupMessages || [])].join('\n\n') });
        }
        if (!deferDeliveryCommit) {
          state.userMessageCount++;
          scheduleCharacterMemoryExtraction(slug, state);
        }
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // GET /api/characters/:slug/proactive
    if (action === 'proactive') {
      const state = getCharState(slug);
      const messages = loadCharacterMessages(slug);
      const now = Date.now();
      const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
      const lastTime = lastMsg?.timestamp || 0;
      const minutesSinceLast = (now - lastTime) / 60000;
      const hour = new Date().getHours();
      const emotion = getEmotion(slug);
      const schedule = getScheduleStatus(slug);

      // 刹车检查
      if (!canSendProactive(slug)) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ message: null, reason: 'brake', conversationState: state.conversationState }));
        return;
      }

      const eventPolicy = readCharacterMeta(slug).event_policy || {};
      if (eventPolicy.mode === 'grounded_low_frequency') {
        const minimumSilenceMinutes = Number(eventPolicy.proactive_minimum_silence_hours || 8) * 60;
        if (minutesSinceLast < minimumSilenceMinutes) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ message: null, reason: 'minimum_silence', conversationState: state.conversationState }));
          return;
        }
        const counter = loadProactiveCounter(slug);
        const checkIntervalMs = Number(eventPolicy.proactive_check_interval_hours || 6) * 60 * 60 * 1000;
        if (counter.lastAttemptAt && now - Number(counter.lastAttemptAt) < checkIntervalMs) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ message: null, reason: 'check_interval', conversationState: state.conversationState }));
          return;
        }
        counter.lastAttemptAt = now;
        saveProactiveCounter(slug);
        const attemptChance = clamp(Number(eventPolicy.proactive_trigger_chance_per_check ?? 0.22), 0, 1);
        if (Math.random() >= attemptChance) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ message: null, reason: 'low_frequency_gate', conversationState: state.conversationState }));
          return;
        }
      }

      // 有理由才发（不是纯概率），加权判断
      let triggerScore = 0;
      if (minutesSinceLast > 360) triggerScore += 30; // 6小时没聊 → 高概率
      if (minutesSinceLast > 180) triggerScore += 15;  // 3小时
      if (weatherCache) {
        const w = (weatherCache.weatherDesc || '').toLowerCase();
        if (w.includes('雨') || w.includes('rain') || w.includes('雪')) triggerScore += 10; // 天气突变
      }
      if (emotion.sad > 40 || emotion.happy > 60) triggerScore += 10; // 情绪波动
      const day = new Date().getDay();
      if (day === 5) triggerScore += 8; // 周五
      if (Math.random() < 0.03) triggerScore += 20; // 梦到你/突然想你

      const shouldSend = triggerScore >= 20 && Math.random() * 100 < triggerScore;
      if (!shouldSend) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ message: null, score: triggerScore, conversationState: state.conversationState }));
        return;
      }

      // 根据触发原因影响生成
      let msg = null;
      try { msg = await generateProactiveMessage(slug); } catch (e) {}
      if (!msg || msg.length < 2) msg = getFallbackProactiveMessage(slug);

      const proactiveMsg = { role: 'assistant', content: msg, timestamp: now, proactive: true };
      messages.push(proactiveMsg);
      saveCharacterMessages(slug, messages);
      onProactiveSent(slug);

      if (state.conversationState === 'paused') state.conversationState = 'active';

      console.log(`[主动][${slug}] 💌 "${msg}" (score=${triggerScore})`);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ message: msg, conversationState: state.conversationState }));
      return;
    }

    // GET /api/characters/:slug/status
    if (action === 'status' && !subaction && req.method === 'GET') {
      const schedule = getScheduleStatus(slug);
      const emotion = getEmotion(slug);
      const mood = getDominantMood(slug);
      const location = getLocation(slug);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        status: schedule.text,
        statusKey: schedule.status,
        mood,
        emotion: { happy: emotion.happy, angry: emotion.angry, sad: emotion.sad, calm: emotion.calm },
        location: location.city,
      }));
      return;
    }

    // POST /api/characters/:slug/voice/check
    if (action === 'voice' && subaction === 'check' && req.method === 'GET') {
      const voiceDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model');
      const hasModel = fs.existsSync(path.join(voiceDir, 'reference.wav'));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ hasVoiceModel: hasModel }));
      return;
    }

    // POST /api/characters/:slug/voice/train — 支持多段音频+文字
    if (action === 'voice' && subaction === 'train' && req.method === 'POST') {
      try {
        const { audio, audios, refTexts } = bodyCache; // audio: 旧版单段; audios[]: 新版多段; refTexts: 对应的文字
        const voiceDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model');
        const samplesDir = path.join(voiceDir, 'samples');
        if (!fs.existsSync(samplesDir)) fs.mkdirSync(samplesDir, { recursive: true });

        // 收集所有音频
        const audioList = audios || (audio ? [audio] : []);
        if (audioList.length === 0) throw new Error('缺少 audio 或 audios 字段');

        // 保存所有音频文件
        const savedPaths = [];
        for (let i = 0; i < audioList.length; i++) {
          const buf = Buffer.from(audioList[i], 'base64');
          const ext = buf[0] === 0x49 && buf[1] === 0x44 ? '.mp3' : '.wav';
          const fname = `sample_${Date.now()}_${i}${ext}`;
          const fpath = path.join(samplesDir, fname);
          fs.writeFileSync(fpath, buf);
          savedPaths.push(fpath);
        }

        // 同时更新 reference.wav（用第一段）
        if (savedPaths.length > 0) {
          fs.copyFileSync(savedPaths[0], path.join(voiceDir, 'reference.wav'));
        }

        // 构建 CLI 参数
        const cliArgs = [
          resolveToolPath('tools/voice_clone.py'),
          'train', slug, ...savedPaths,
        ];
        if (refTexts && refTexts.length > 0) {
          const textStr = refTexts.filter(Boolean).map(t => t.trim()).join('|');
          if (textStr) cliArgs.push('--ref-text', textStr);
        }

        // 用 spawn 流式读取训练进度
        const { spawn } = require('child_process');
        const child = spawn(PYTHON_TTS, cliArgs, { timeout: 300000, env: PYTHON_ENV });
        let stdout = '', progress = 5;
        child.stdout.on('data', (d) => {
          const chunk = d.toString();
          stdout += chunk;
          // 提取进度
          const pm = chunk.match(/TRAIN_PROGRESS\s+(\d+)/);
          if (pm) progress = parseInt(pm[1]);
        });
        child.on('close', (code) => {
          const ok = code === 0 && stdout.includes('TRAIN_OK');
          console.log(`[语音训练][${slug}] ${ok ? '✅' : '❌'} ${audioList.length}段音频 (code:${code})`);
          res.writeHead(ok ? 200 : 500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: ok, audioCount: savedPaths.length, output: stdout.trim(), hasEmbedding: stdout.includes('声纹已提取') }));
        });
        child.on('error', (err) => {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err.message }));
        });
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // GET /api/characters/:slug/voice/sample-audio/:filename — 试听训练样本
    if (action === 'voice' && subaction === 'sample-audio' && req.method === 'GET') {
      const parts = pathname.split('/');
      const fname = parts[parts.length - 1];
      if (!/^[\w.-]+$/.test(fname)) { res.writeHead(400); res.end(); return; }
      const fpath = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model', 'samples', fname);
      if (fs.existsSync(fpath)) {
        const data = fs.readFileSync(fpath);
        const ext = path.extname(fname).toLowerCase();
        const mime = ext === '.mp3' ? 'audio/mpeg' : 'audio/wav';
        res.writeHead(200, { 'Content-Type': mime, 'Content-Length': data.length, 'Cache-Control': 'max-age=3600' });
        res.end(data);
      } else { res.writeHead(404); res.end(); }
      return;
    }

    // GET /api/characters/:slug/voice/samples — 列出训练样本（含质量评分）
    if (action === 'voice' && subaction === 'samples' && req.method === 'GET') {
      const samplesDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model', 'samples');
      const meta = JSON.parse(readText(path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model', 'meta.json')) || '{}');
      const scores = meta.scores || [];
      const scoreMap = {};
      for (const s of scores) { scoreMap[s.file] = s; }
      const files = [];
      if (fs.existsSync(samplesDir)) {
        const list = fs.readdirSync(samplesDir);
        for (const f of list) {
          const fp = path.join(samplesDir, f);
          const sq = scoreMap[f] || {};
          files.push({
            name: f, size: fs.statSync(fp).size, time: fs.statSync(fp).mtimeMs,
            grade: sq.grade || '?', duration: sq.duration || 0, snr: sq.snr_db || 0, label: sq.label || '',
          });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        slug, count: files.length, files,
        refText: meta.ref_text || '',
        hasEmbedding: meta.has_embedding || false,
        trainedAt: meta.trained_at || '',
        hasModel: files.length > 0,
      }));
      return;
    }

    // POST /api/characters/:slug/voice/delete-sample
    if (action === 'voice' && subaction === 'delete-sample' && req.method === 'POST') {
      const { filename } = bodyCache;
      if (!filename) { res.writeHead(400); res.end(JSON.stringify({ error: 'missing filename' })); return; }
      const filepath = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model', 'samples', filename);
      if (fs.existsSync(filepath)) {
        fs.unlinkSync(filepath);
        // 更新 meta
        const voiceDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model');
        const samplesDir = path.join(voiceDir, 'samples');
        const remaining = fs.existsSync(samplesDir) ? fs.readdirSync(samplesDir) : [];
        const metaPath = path.join(voiceDir, 'meta.json');
        const meta = JSON.parse(readText(metaPath) || '{}');
        meta.audio_count = remaining.length;
        meta.samples = remaining;
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
        if (remaining.length > 0) {
          fs.copyFileSync(path.join(samplesDir, remaining[0]), path.join(voiceDir, 'reference.wav'));
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, remaining: remaining.length }));
      } else {
        res.writeHead(404); res.end(JSON.stringify({ error: 'file not found' }));
      }
      return;
    }

    // POST /api/characters/:slug/voice/batch-delete — 批量删除
    if (action === 'voice' && subaction === 'batch-delete' && req.method === 'POST') {
      const { filenames } = bodyCache;
      if (!filenames || !Array.isArray(filenames)) { res.writeHead(400); res.end(JSON.stringify({ error: 'missing filenames array' })); return; }
      const samplesDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model', 'samples');
      let deleted = 0;
      for (const fn of filenames) {
        const fp = path.join(samplesDir, fn);
        if (fs.existsSync(fp)) { fs.unlinkSync(fp); deleted++; }
      }
      const voiceDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_model');
      const remaining = fs.existsSync(samplesDir) ? fs.readdirSync(samplesDir) : [];
      const metaPath = path.join(voiceDir, 'meta.json');
      const meta = JSON.parse(readText(metaPath) || '{}');
      meta.audio_count = remaining.length;
      meta.samples = remaining;
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
      if (remaining.length > 0) {
        fs.copyFileSync(path.join(samplesDir, remaining[0]), path.join(voiceDir, 'reference.wav'));
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, deleted, remaining: remaining.length }));
      return;
    }

    // POST /api/characters/:slug/voice-msg — 保存语音消息音频
    if (action === 'voice-msg' && !subaction && req.method === 'POST') {
      try {
        const { audio, mimeType } = bodyCache;
        if (!audio) throw new Error('missing audio');
        const voiceMsgDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_msgs');
        if (!fs.existsSync(voiceMsgDir)) fs.mkdirSync(voiceMsgDir, { recursive: true });
        const fname = `v_${Date.now()}.${getAudioFileExtension(mimeType)}`;
        fs.writeFileSync(path.join(voiceMsgDir, fname), Buffer.from(audio, 'base64'));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ filename: fname, mimeType: getAudioContentType(fname) }));
      } catch(e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // GET /api/characters/:slug/voice-msg/:filename — 读取语音消息音频
    if (action === 'voice-msg' && subaction && req.method === 'GET') {
      if (!/^[\w.-]+$/.test(subaction)) { res.writeHead(400); res.end(); return; }
      const fpath = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_msgs', subaction);
      if (fs.existsSync(fpath)) {
        const data = fs.readFileSync(fpath);
        res.writeHead(200, { 'Content-Type': getAudioContentType(subaction), 'Content-Length': data.length, 'Cache-Control': 'max-age=31536000' });
        res.end(data);
      } else { res.writeHead(404); res.end(); }
      return;
    }

    if (action === 'voice-cache' && subaction === 'manifest' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        phrases: getVoiceCacheManifest(slug),
        strictOriginalVoice: true,
      }));
      return;
    }

    // GET /api/characters/:slug/voice-input/:filename — 读取用户本轮原始录音，方便调试 ASR/VAD
    if (action === 'voice-input' && subaction && req.method === 'GET') {
      if (!/^[\w.-]+$/.test(subaction)) { res.writeHead(400); res.end(); return; }
      const fpath = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_inputs', subaction);
      if (fs.existsSync(fpath)) {
        const data = fs.readFileSync(fpath);
        res.writeHead(200, { 'Content-Type': getAudioContentType(subaction), 'Content-Length': data.length, 'Cache-Control': 'no-cache' });
        res.end(data);
      } else { res.writeHead(404); res.end(); }
      return;
    }

    // GET /api/characters/:slug/voice-inputs?limit=10 — 最近原始录音及 ASR 诊断
    if (action === 'voice-inputs' && !subaction && req.method === 'GET') {
      const items = listVoiceInputItems(slug, url.searchParams.get('limit') || 10);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ items }));
      return;
    }

    // GET /api/characters/:slug/voice-inputs/analysis?limit=10 — 最近录音诊断汇总
    if (action === 'voice-inputs' && subaction === 'analysis' && req.method === 'GET') {
      const rawItems = listVoiceInputItems(slug, url.searchParams.get('limit') || 10);
      const items = rawItems.map(item => ({
        file: item.file,
        url: item.url,
        accepted: !!item.accepted,
        rejectReason: item.rejectReason || null,
        text: item.text || '',
        bytes: item.bytes,
        asrMs: item.asrMs,
        noSpeechProb: item.noSpeechProb,
        avgLogprob: item.avgLogprob,
        clientMeta: item.clientMeta || null,
        diagnosis: classifyVoiceInput(item),
      }));
      const summary = {
        total: items.length,
        accepted: items.filter(item => item.accepted).length,
        rejected: items.filter(item => !item.accepted).length,
        hasClientMeta: items.filter(item => item.clientMeta).length,
      };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ slug, summary, items }));
      return;
    }

    // POST /api/characters/:slug/asr-test — 临时 ASR 单测入口，只识别，不触发聊天/TTS/记忆
    if (action === 'asr-test' && !subaction && req.method === 'POST') {
      try {
        const { audio, mimeType } = bodyCache;
        const clientMeta = bodyCache && typeof bodyCache.clientMeta === 'object' && !Array.isArray(bodyCache.clientMeta)
          ? bodyCache.clientMeta
          : null;
        const diagnosticOnly = bodyCache?.diagnosticOnly === true;
        if (!audio) throw new Error('missing audio');
        const startedAt = Date.now();
        const decodedAudio = decodeAudioBase64(audio);
        const inputExt = getAudioFileExtension(mimeType || decodedAudio.mimeType || 'audio/wav');
        const tmpPath = path.join(os.tmpdir(), `asr_test_${Date.now()}.${inputExt}`);
        fs.writeFileSync(tmpPath, decodedAudio.buffer);

        const voiceInputDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_inputs');
        const inputAudioFile = diagnosticOnly ? null : `u_${Date.now()}.${inputExt}`;
        const inputAudioPath = inputAudioFile ? path.join(voiceInputDir, inputAudioFile) : null;
        if (inputAudioPath) {
          if (!fs.existsSync(voiceInputDir)) fs.mkdirSync(voiceInputDir, { recursive: true });
          fs.copyFileSync(tmpPath, inputAudioPath);
        }
        const inputAudioUrl = inputAudioFile ? `/api/characters/${slug}/voice-input/${inputAudioFile}` : null;

        transcribeAudio(tmpPath, true, (err, text, asrMeta = {}) => {
          const asrDoneAt = Date.now();
          try { fs.unlinkSync(tmpPath); } catch (e) {}
          text = normalizeChineseTranscript(text);
          const noSpeechProb = Number(asrMeta.noSpeechProb || 0);
          const avgLogprob = Number(asrMeta.avgLogprob || 0);
          const cjkCount = (text.match(/[\u3400-\u9FFF]/g) || []).length;
          const likelySilent = noSpeechProb > 0.92 || (noSpeechProb > 0.88 && cjkCount < 2);
          const lowConfidence = avgLogprob < -1.65 && cjkCount < 4;
          const rejectReason = err
            ? 'asr_error'
            : likelySilent
              ? 'likely_silent'
              : lowConfidence
                ? 'low_confidence'
                : !isValidChineseTranscript(text)
                  ? 'invalid_transcript'
                  : null;
          const result = {
            inputAudioFile,
            inputAudioUrl,
            mimeType: mimeType || decodedAudio.mimeType || null,
            bytes: decodedAudio.buffer.length,
            createdAt: startedAt,
            asrMs: asrDoneAt - startedAt,
            text,
            noSpeechProb,
            avgLogprob,
            cjkCount,
            clientMeta,
            diagnosticOnly,
            accepted: !rejectReason,
            rejectReason,
            error: err ? String(err.message || err) : undefined,
          };
          if (inputAudioPath) writeJsonFileSafe(inputAudioPath + '.json', result);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ...result,
            diagnosis: classifyVoiceInput(result),
            latency: { asrMs: asrDoneAt - startedAt, totalMs: Date.now() - startedAt },
          }));
        });
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (action === 'voice-cache' && subaction === 'file' && req.method === 'GET') {
      const filename = pathParts[5];
      if (!/^[\w.-]+$/.test(filename || '')) { res.writeHead(400); res.end(); return; }
      const allowed = new Set(VOICE_CACHE_PHRASES.map(item => item.file));
      if (!allowed.has(filename)) { res.writeHead(404); res.end(); return; }
      const fpath = path.join(getVoiceCacheDir(slug), filename);
      if (!fs.existsSync(fpath)) { res.writeHead(404); res.end(); return; }
      const data = fs.readFileSync(fpath);
      res.writeHead(200, {
        'Content-Type': getAudioContentType(filename),
        'Content-Length': data.length,
        'Cache-Control': 'max-age=31536000',
      });
      res.end(data);
      return;
    }

    if (action === 'voice-cache' && subaction === 'generate' && req.method === 'POST') {
      generateVoiceCache(slug, (err, result) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          success: result.failed.length === 0,
          ...result,
          phrases: getVoiceCacheManifest(slug),
        }));
      });
      return;
    }

    // POST /api/characters/:slug/voice-message
    if (action === 'voice-message' && !subaction && req.method === 'POST') {
      try {
        const { audio, mimeType, history, fast, voiceMode, ttsProvider } = bodyCache;
        const requestedVoiceProvider = String(
          ttsProvider || (voiceMode === 'cosyvoice' ? 'cosyvoice' : CLONE_TTS_PROVIDER),
        ).trim().toLowerCase();
        const clientMeta = bodyCache && typeof bodyCache.clientMeta === 'object' && !Array.isArray(bodyCache.clientMeta)
          ? bodyCache.clientMeta
          : null;
        if (!audio) throw new Error('missing audio');
        const startedAt = Date.now();
        const voiceRequestId = `${slug}-voice-${startedAt}-${Math.random().toString(36).slice(2, 8)}`;
        const tmpDir = os.tmpdir();
        const decodedAudio = decodeAudioBase64(audio);
        const inputExt = getAudioFileExtension(mimeType || decodedAudio.mimeType);
        const audioPath = path.join(tmpDir, `vm_${Date.now()}.${inputExt}`);
        fs.writeFileSync(audioPath, decodedAudio.buffer);
        const voiceInputDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_inputs');
        if (!fs.existsSync(voiceInputDir)) fs.mkdirSync(voiceInputDir, { recursive: true });
        const inputAudioFile = `u_${Date.now()}.${inputExt}`;
        const inputAudioPath = path.join(voiceInputDir, inputAudioFile);
        fs.copyFileSync(audioPath, inputAudioPath);
        const inputAudioUrl = `/api/characters/${slug}/voice-input/${inputAudioFile}`;

        transcribeAudio(audioPath, !!fast, (err, text, asrMeta = {}) => {
          const asrDoneAt = Date.now();
          try { fs.unlinkSync(audioPath); } catch (e) {}
          text = normalizeChineseTranscript(text);
          const noSpeechProb = Number(asrMeta.noSpeechProb || 0);
          const avgLogprob = Number(asrMeta.avgLogprob || 0);
          const cjkCount = (text.match(/[\u3400-\u9FFF]/g) || []).length;
          const likelySilent = noSpeechProb > 0.92 || (noSpeechProb > 0.88 && cjkCount < 2);
          const lowConfidence = avgLogprob < -1.65 && cjkCount < 4;
          const rejectReason = err
            ? 'asr_error'
            : likelySilent
              ? 'likely_silent'
              : lowConfidence
                ? 'low_confidence'
                : !isValidChineseTranscript(text)
                  ? 'invalid_transcript'
                  : null;
          writeJsonFileSafe(inputAudioPath + '.json', {
            inputAudioFile,
            inputAudioUrl,
            mimeType: mimeType || decodedAudio.mimeType || null,
            bytes: decodedAudio.buffer.length,
            createdAt: startedAt,
            asrMs: asrDoneAt - startedAt,
            text,
            noSpeechProb,
            avgLogprob,
            cjkCount,
            clientMeta,
            accepted: !rejectReason,
            rejectReason,
            error: err ? String(err.message || err) : undefined,
          });
          if (err || likelySilent || lowConfidence || !isValidChineseTranscript(text)) {
            const voiceRetryText = slug === 'guabao' ? '没听清，再说一遍？' : '没听清，宝宝再说一遍。';
            const cached = readVoiceCacheAudio(slug, chooseVoiceCacheItem(slug, voiceRetryText, 'worried'));
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
              text: '',
              reply: cached?.item?.text || voiceRetryText,
              spokenText: cached?.item?.text || voiceRetryText,
              replyAudio: cached?.base64 || null,
              replyAudioUrl: cached ? `/api/characters/${slug}/voice-cache/file/${cached.file}` : null,
              replyMimeType: cached?.mimeType || null,
              voiceStatus: cached ? 'cache_ready' : 'text_only',
              error: 'transcribe_failed',
              asr: { noSpeechProb, avgLogprob, text, inputAudioFile, inputAudioUrl, clientMeta },
              latency: { asrMs: asrDoneAt - startedAt, totalMs: Date.now() - startedAt },
            }));
            return;
          }

          updateEmotion(slug, text);
          const updatedSt = getEmotionState(slug);
          wsBroadcast(slug, { type: 'mood', mood: updatedSt.current, intensity: updatedSt.intensity, warmth: updatedSt.warmth });

          const info = fast
            ? buildFastVoiceCallSystemPrompt(slug, text)
            : buildCharacterSystemPrompt(slug, { refreshMicro: true, userMessage: text });
          const messages = [{ role: 'system', content: info.system }];
          if (Array.isArray(history)) {
            history.slice(-10).forEach(h => {
              if (h.role === 'user' || h.role === 'assistant') {
                messages.push({ role: h.role, content: h.content });
              }
            });
          }
          if (fast) {
            messages.push({
              role: 'system',
              content: '当前是实时语音电话。请像真人电话一样秒回，只回1句，最多24个中文字。不要解释，不要长篇，不要客服腔。保留小鱼的人设、亲密感和当前情绪。',
            });
          }
          messages.push({ role: 'user', content: text });

          const usedVoiceGraph = Boolean(replyRuntime && REPLY_GRAPH_MODE === 'main');
          const voiceReplyPromise = usedVoiceGraph
            ? runMainReplyGraph({
              requestId: voiceRequestId,
              slug,
              source: 'voice',
              userMessage: text,
              history: Array.isArray(history) ? history : [],
              emotion: updatedSt,
              fast: Boolean(fast),
            }).then(result => result?.finalReply || naturalVoiceFallback())
            : callDeepSeekAPI(messages, 0.85, getVoiceReplyTokenLimit(fast), fast ? VOICE_LLM_PROVIDER : null);

          voiceReplyPromise.then(async (reply) => {
            const llmDoneAt = Date.now();
            if (!reply) reply = naturalVoiceFallback();
            const rawVoiceReply = reply;
            reply = compactVoiceReply(reply, fast);
            reply = enforceMemoryEvidenceReply(slug, text, reply).reply;
            updateLanguageStyleRuntime(slug, reply);
            if (!usedVoiceGraph) {
              queueShadowComparison({
                requestId: voiceRequestId,
                slug,
                source: 'voice',
                userMessage: text,
                history: Array.isArray(history) ? history : [],
                emotion: updatedSt,
                rawReply: rawVoiceReply,
                legacyReply: reply,
              });
            }
            const cleanReply = cleanTextForTTS((reply || '').replace(/^\[?语音\]?\s*[:：]?\s*/g, '')) || reply;
            const voicePlan = fast ? buildFastVoicePerformance(cleanReply, slug) : buildVoicePerformance(cleanReply, slug);
            const cloneOutPath = path.join(tmpDir, `vm_out_${Date.now()}.wav`);
            const edgeOutPath = path.join(tmpDir, `vm_out_${Date.now()}.mp3`);
            const voiceMsgDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice_msgs');
            if (!fs.existsSync(voiceMsgDir)) fs.mkdirSync(voiceMsgDir, { recursive: true });

            function persistAndRespond(audioFile, fallbackMimeType, voiceError, spokenTextOverride, voiceStatusOverride) {
              const ttsDoneAt = Date.now();
              const assistantContent = spokenTextOverride || reply;
              let replyAudio = null;
              let replyVoiceFile = null;
              let replyMimeType = fallbackMimeType || null;
              if (audioFile && fs.existsSync(audioFile)) {
                const ext = path.extname(audioFile).replace('.', '') || getAudioFileExtension(replyMimeType);
                replyVoiceFile = `v_${Date.now()}.${ext}`;
                const finalPath = path.join(voiceMsgDir, replyVoiceFile);
                fs.copyFileSync(audioFile, finalPath);
                const data = fs.readFileSync(finalPath);
                replyAudio = data.toString('base64');
                replyMimeType = getAudioContentType(replyVoiceFile);
              }
              try { fs.unlinkSync(cloneOutPath); } catch (e) {}
              try { fs.unlinkSync(edgeOutPath); } catch (e) {}

              const now = Date.now();
              const msgs = loadCharacterMessages(slug);
              msgs.push({ role: 'user', content: `[语音] ${text}`, timestamp: now });
              msgs.push({
                role: 'assistant',
                content: assistantContent,
                timestamp: Date.now(),
                isVoice: !!replyVoiceFile,
                voiceFile: replyVoiceFile || undefined,
              });
              saveCharacterMessages(slug, msgs);
              onUserReplied(slug);

              const state = getCharState(slug);
              state.conversationBuffer.push({ role: 'user', content: text });
              state.conversationBuffer.push({ role: 'assistant', content: assistantContent });
              state.userMessageCount++;
              if (state.userMessageCount % MEMORY_EXTRACT_INTERVAL === 0 && !state.isExtracting) {
                state.isExtracting = true;
                memoryExtractor.processConversation(state.conversationBuffer, {
                  exesDir: path.join(ECHOES_DIR_ROOT, slug), forceExtract: false,
                }).then(r => {
                  state.isExtracting = false;
                  r?.has_new_info
                    ? console.log(`[记忆][${slug}] 语音回合已更新 v${r.version}`)
                    : console.log(`[记忆][${slug}] 语音回合无需更新`);
                }).catch(err => {
                  state.isExtracting = false;
                  console.warn(`[记忆][${slug}] 语音回合提取失败:`, err.message);
                });
              }

              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({
                text,
                reply,
                spokenText: spokenTextOverride || reply,
                replyAudio,
                replyVoiceFile,
                replyAudioUrl: replyVoiceFile ? `/api/characters/${slug}/voice-msg/${replyVoiceFile}` : null,
                replyMimeType,
                mood: updatedSt.current,
                emotionIntensity: updatedSt.intensity,
                voiceStatus: voiceStatusOverride || (replyVoiceFile ? 'clone_ready' : (voiceError ? 'clone_unavailable' : 'text_only')),
                voiceError: voiceError ? String(voiceError.message || voiceError) : undefined,
                asr: { noSpeechProb, avgLogprob, text, inputAudioFile, inputAudioUrl, clientMeta },
                latency: {
                  asrMs: asrDoneAt - startedAt,
                  llmMs: llmDoneAt - asrDoneAt,
                  ttsMs: ttsDoneAt - llmDoneAt,
                  totalMs: ttsDoneAt - startedAt,
                },
              }));
            }

            const instruct = getEmotionInstruct(cleanReply, slug);
            const useCloneVoice = voiceMode === 'clone' || voiceMode === 'cosyvoice' || (!fast && voiceMode !== 'edge');
            if (fast && voiceMode === 'cache') {
              const cached = readVoiceCacheAudio(slug, chooseVoiceCacheItem(slug, cleanReply, updatedSt.current));
              if (cached) {
                persistAndRespond(cached.path, cached.mimeType, null, cached.item.text, 'cache_ready');
                return;
              }
            }
            if (!useCloneVoice) {
              synthesizeEdgeTTSFile(voicePlan.text, edgeOutPath, null, (edgeErr) => {
                if (edgeErr) {
                  console.warn('[voice-message] fast TTS failed:', edgeErr.message);
                  synthesizeManagedCloneAudio({
                    slug,
                    text: voicePlan.text,
                    outputPath: cloneOutPath,
                    instruct: voicePlan.instruct || instruct,
                    preferredProvider: requestedVoiceProvider,
                    fast: true,
                    timeoutMs: 10000,
                  }, (cloneErr, managedResult) => {
                    if (!cloneErr && fs.existsSync(cloneOutPath)) {
                      const status = managedResult?.providerId === 'cosyvoice' ? 'cosyvoice_fallback_ready' : 'clone_fallback_ready';
                      persistAndRespond(cloneOutPath, 'audio/wav', edgeErr, voicePlan.text, status);
                      return;
                    }
                    console.warn('[voice-message] fast clone fallback failed:', cloneErr?.message || cloneErr);
                    const cached = readVoiceCacheAudio(slug, chooseVoiceCacheItem(slug, cleanReply, updatedSt.current));
                    if (cached) {
                      persistAndRespond(cached.path, cached.mimeType, cloneErr || edgeErr, cached.item.text, 'cache_fallback_ready');
                      return;
                    }
                    persistAndRespond(null, null, cloneErr || edgeErr);
                  });
                  return;
                }
                persistAndRespond(edgeOutPath, 'audio/mpeg', null, voicePlan.text, 'dynamic_ready');
              }, true);
              return;
            }
            synthesizeManagedCloneAudio({
              slug,
              text: voicePlan.text,
              outputPath: cloneOutPath,
              instruct: voicePlan.instruct || instruct,
              preferredProvider: requestedVoiceProvider,
              fast,
              timeoutMs: fast ? 45000 : 180000,
            }, (workerErr, managedResult) => {
              if (!workerErr && fs.existsSync(cloneOutPath)) {
                const status = managedResult?.providerId === 'cosyvoice' ? 'cosyvoice_ready' : 'clone_ready';
                persistAndRespond(cloneOutPath, 'audio/wav', null, voicePlan.text, status);
                return;
              }
              console.warn('[voice-message] clone worker failed:', workerErr?.message || workerErr);
              if (voiceMode === 'clone') {
                const cached = readVoiceCacheAudio(slug, chooseVoiceCacheItem(slug, cleanReply, updatedSt.current));
                if (cached) {
                  persistAndRespond(cached.path, cached.mimeType, workerErr, cached.item.text, 'cache_fallback_ready');
                  return;
                }
                persistAndRespond(null, null, workerErr);
                return;
              }
              synthesizeEdgeTTSFile(voicePlan.text, edgeOutPath, null, (edgeErr) => {
                if (edgeErr) {
                  console.warn('[voice-message] TTS fallback failed:', edgeErr.message);
                  persistAndRespond(null, null, edgeErr);
                  return;
                }
                persistAndRespond(edgeOutPath, 'audio/mpeg');
              });
            });
            return;
          }).catch(e => {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: e.message }));
          });
        });
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // POST /api/characters/:slug/location
    if (action === 'location' && !subaction && req.method === 'POST') {
      const { city } = bodyCache;
      if (!city) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: '缺少 city' })); return; }
      saveLocation(slug, city);
      console.log(`[位置][${slug}] 手动设置 → ${city}`);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, city }));
      return;
    }

    // POST /api/characters/:slug/memory/extract
    if (action === 'memory' && subaction === 'extract' && req.method === 'POST') {
      const state = getCharState(slug);
      if (state.isExtracting) {
        res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '正在提取中' }));
        return;
      }
      state.isExtracting = true;
      try {
        const result = await memoryExtractor.processConversation(state.conversationBuffer, {
          exesDir: path.join(ECHOES_DIR_ROOT, slug),
          forceExtract: !!bodyCache.forceExtract,
        });
        state.isExtracting = false;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      } catch (err) {
        state.isExtracting = false;
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // GET /api/characters/:slug/memory/history
    if (action === 'memory' && subaction === 'history') {
      const state = getCharState(slug);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        total_messages: state.userMessageCount,
        extraction_count: Math.floor(state.userMessageCount / MEMORY_EXTRACT_INTERVAL),
        buffer_size: state.conversationBuffer.length,
        is_extracting: state.isExtracting,
        conversationState: state.conversationState,
      }));
      return;
    }

    // POST /api/characters/:slug/memory/reset-buffer
    if (action === 'memory' && subaction === 'reset-buffer' && req.method === 'POST') {
      getCharState(slug).conversationBuffer = [];
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // GET /api/characters/:slug/conversation-state
    if (action === 'conversation-state' && !subaction && req.method === 'GET') {
      const state = getCharState(slug);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        state: state.conversationState,
        pausedAt: state.conversationPausedAt,
        lastUserMessage: state.lastUserMessageTime,
      }));
      return;
    }

    // POST /api/characters/:slug/import/persona
    if (action === 'import' && subaction === 'persona' && req.method === 'POST') {
      try {
        const { content } = bodyCache;
        if (!content) throw new Error('缺少 content');
        fs.writeFileSync(path.join(ECHOES_DIR_ROOT, slug, 'persona.md'), content, 'utf-8');
        const metaPath = path.join(ECHOES_DIR_ROOT, slug, 'meta.json');
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        const verNum = parseInt((meta.version || 'v1').replace('v', '')) + 1;
        meta.version = `v${verNum}`;
        meta.updated_at = new Date().toISOString().slice(0, 10);
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
        console.log(`[导入][${slug}] ✅ 人设已更新`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, length: content.length }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // POST /api/characters/:slug/import/history
    if (action === 'import' && subaction === 'history' && req.method === 'POST') {
      try {
        const { content } = bodyCache;
        if (!content) throw new Error('缺少 content');

        // 解析时间戳的辅助函数
        function parseTimestamp(ts) {
          if (!ts || ts === '') return Date.now();
          if (typeof ts === 'number') return ts < 1e12 ? ts * 1000 : ts;
          const d = new Date(ts.replace ? ts.replace(/[年月]/g, '-').replace(/日/g, ' ').replace(/[\/]/g, '-') : ts);
          const t = d.getTime();
          return isNaN(t) ? Date.now() : t;
        }

        let imported = [];
        try {
          const parsed = JSON.parse(content);
          if (Array.isArray(parsed)) imported = parsed;
          else if (parsed.messages) imported = parsed.messages;
        } catch (e) {
          // 尝试解析微信导出的 TXT 格式
          const lines = content.split('\n').filter(l => l.trim());
          const pattern = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}[\s\d:]*)\s+(.+?)[:：]\s*(.+)$/;
          for (const line of lines) {
            const m = line.match(pattern);
            if (m) {
              imported.push({
                role: 'user',
                content: m[3].trim(),
                timestamp: parseTimestamp(m[1].trim()),
                sender: m[2].trim(),
              });
            }
          }
        }

        if (imported.length === 0) throw new Error('未能解析到任何消息');

        // 保留每条消息的原始 timestamp
        imported = imported.map(m => ({
          role: m.role || 'user',
          content: m.content || '',
          timestamp: parseTimestamp(m.timestamp),
          sender: m.sender || '',
        }));

        const total = imported.length;
        const taskId = createImportTask(total);

        // 流式写入独立文件 data/imported_history.json（不混入 chat_history.json）
        const dir = path.join(ECHOES_DIR_ROOT, slug, 'data');
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const importFile = path.join(dir, 'imported_history.json');

        // 读取已有导入记录
        let existingImport = [];
        try {
          if (fs.existsSync(importFile)) {
            existingImport = JSON.parse(fs.readFileSync(importFile, 'utf-8'));
          }
        } catch (e) {}

        const merged = [...existingImport, ...imported];
        const batchSize = 500;
        const writeStream = fs.createWriteStream(importFile);
        writeStream.write('[\n');

        for (let i = 0; i < merged.length; i++) {
          const comma = i < merged.length - 1 ? ',' : '';
          writeStream.write('  ' + JSON.stringify(merged[i]) + comma + '\n');

          // 每 500 条让出事件循环
          if (i % batchSize === 0 && i > 0) {
            const progress = Math.round((i / merged.length) * 100);
            const task = importTasks.get(taskId);
            if (task) { task.progress = progress; task.message = `已写入 ${i}/${merged.length} 条...`; }
            await new Promise(r => setTimeout(r, 0));
          }
        }

        writeStream.write(']\n');
        await new Promise((resolve, reject) => {
          writeStream.end(err => err ? reject(err) : resolve());
        });

        const task = importTasks.get(taskId);
        if (task) { task.status = 'done'; task.progress = 100; task.message = `导入完成，共 ${imported.length} 条`; }

        console.log(`[导入][${slug}] ✅ ${imported.length} 条 → imported_history.json`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, count: imported.length, total: merged.length, taskId }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // GET /api/characters/:slug/imported-history
    if (action === 'imported-history' && !subaction && req.method === 'GET') {
      const file = path.join(ECHOES_DIR_ROOT, slug, 'data', 'imported_history.json');
      try {
        const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : [];
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ messages: data, count: data.length }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ messages: [], count: 0 }));
      }
      return;
    }

    // POST /api/characters/:slug/import/avatar
    if (action === 'import' && subaction === 'avatar' && req.method === 'POST') {
      try {
        const { image } = bodyCache;
        if (!image) throw new Error('缺少 image');
        fs.writeFileSync(path.join(ECHOES_DIR_ROOT, slug, 'avatar.jpg'), Buffer.from(image, 'base64'));
        console.log(`[导入][${slug}] ✅ 头像已更新`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // ========== 表情包 API ==========
    // GET /api/characters/:slug/stickers
    if (action === 'stickers' && !subaction && req.method === 'GET') {
      const stickerDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'stickers');
      const stickers = [];
      if (fs.existsSync(stickerDir)) {
        const files = fs.readdirSync(stickerDir).filter(f => /\.(png|jpg|jpeg|gif|webp)$/i.test(f));
        for (const f of files) {
          const data = fs.readFileSync(path.join(stickerDir, f));
          stickers.push({
            name: f,
            base64: 'data:image/' + f.split('.').pop().replace('jpg','jpeg') + ';base64,' + data.toString('base64'),
          });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ stickers }));
      return;
    }

    // POST /api/characters/:slug/stickers
    if (action === 'stickers' && !subaction && req.method === 'POST') {
      try {
        const { images } = bodyCache;
        if (!images || !Array.isArray(images) || images.length === 0) throw new Error('缺少 images 数组');
        const stickerDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'stickers');
        if (!fs.existsSync(stickerDir)) fs.mkdirSync(stickerDir, { recursive: true });
        let count = 0;
        for (let i = 0; i < images.length; i++) {
          const img = images[i];
          if (!img.base64) continue;
          const ext = (img.name || '').split('.').pop() || 'png';
          fs.writeFileSync(path.join(stickerDir, `sticker_${Date.now()}_${i}.${ext}`), Buffer.from(img.base64, 'base64'));
          count++;
        }
        console.log(`[表情][${slug}] ✅ 导入 ${count} 个表情`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, count }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // ========== 语音包 API ==========
    // GET /api/characters/:slug/voice
    if (action === 'voice' && !subaction && req.method === 'GET') {
      const voiceDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice');
      const voices = [];
      if (fs.existsSync(voiceDir)) {
        const files = fs.readdirSync(voiceDir).filter(f => f.endsWith('.json'));
        for (const f of files) {
          try {
            const meta = JSON.parse(fs.readFileSync(path.join(voiceDir, f), 'utf-8'));
            voices.push(meta);
          } catch (e) {}
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ voices }));
      return;
    }

    // POST /api/characters/:slug/voice
    if (action === 'voice' && !subaction && req.method === 'POST') {
      try {
        const { audio, keywords, name } = bodyCache;
        if (!audio) throw new Error('缺少 audio (base64)');
        if (!keywords && !name) throw new Error('缺少 keywords 或 name');
        const voiceDir = path.join(ECHOES_DIR_ROOT, slug, 'data', 'voice');
        if (!fs.existsSync(voiceDir)) fs.mkdirSync(voiceDir, { recursive: true });
        const voiceId = 'voice_' + Date.now().toString(36);
        const audioFile = path.join(voiceDir, voiceId + '.mp3');
        fs.writeFileSync(audioFile, Buffer.from(audio, 'base64'));
        const meta = {
          id: voiceId,
          name: name || keywords,
          keywords: (keywords || name || '').split(/[,，、]/).map(k => k.trim()).filter(Boolean),
          file: voiceId + '.mp3',
          created: new Date().toISOString(),
        };
        fs.writeFileSync(path.join(voiceDir, voiceId + '.json'), JSON.stringify(meta, null, 2), 'utf-8');
        console.log(`[语音][${slug}] ✅ 导入: "${meta.name}" (关键词: ${meta.keywords.join(', ')})`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, voice: meta }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '未知的角色 API' }));
    return;
  }

  // ---- 新版聊天应用 chat-app.html ----
  if (pathname === '/app') {
    const appFile = path.join(BASE_DIR, 'chat-app.html');
    const data = readFile(appFile);
    if (data) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    } else {
      res.writeHead(404); res.end('请先创建 chat-app.html');
    }
    return;
  }

  if (pathname === '/call') {
    const callFile = path.join(BASE_DIR, 'call-app.html');
    const data = readFile(callFile);
    if (data) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      res.end(data);
    } else {
      res.writeHead(404); res.end('call-app.html not found');
    }
    return;
  }

  if (pathname === '/asr-test') {
    const asrTestFile = path.join(BASE_DIR, 'asr-test.html');
    const data = readFile(asrTestFile);
    if (data) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      res.end(data);
    } else {
      res.writeHead(404); res.end('asr-test.html not found');
    }
    return;
  }

  // ---- Static files ----
  if (pathname.startsWith('/assets/')) {
    const rel = decodeURIComponent(pathname.replace(/^\/assets\//, ''));
    if (rel.includes('..') || path.isAbsolute(rel)) {
      res.writeHead(400);
      res.end('bad asset path');
      return;
    }
    const assetPath = path.join(__dirname, '..', 'assets', rel);
    const data = readFile(assetPath);
    if (data) {
      const ext = path.extname(assetPath).toLowerCase();
      const type = MIME[ext]
        || (ext === '.webp' ? 'image/webp' : 'application/octet-stream');
      const cacheControl = ext === '.css' || ext === '.js'
        ? 'no-cache, no-store, must-revalidate'
        : 'max-age=3600';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cacheControl });
      res.end(data);
    } else {
      res.writeHead(404);
      res.end();
    }
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    const data = readFile(FILES.html);
    if (data) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      res.end(data);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>灵犀 Chat Server</h1>');
    }
    return;
  }

  // 头像静态服务
  if (pathname === '/avatar/user') {
    const data = readFile(FILES.userAvatar) || readFile(FILES.avatarUser);
    if (data) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      res.end(data);
    } else { res.writeHead(404); res.end(); }
    return;
  }
  if (pathname === '/avatar/example-anime') {
    const data = readFile(FILES.avatarAnime);
    if (data) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=3600' });
      res.end(data);
    } else { res.writeHead(404); res.end(); }
    return;
  }
  if (pathname === '/avatar/example') {
    const data = readFile(FILES.avatarXiaoyu);
    if (data) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=3600' });
      res.end(data);
    } else { res.writeHead(404); res.end(); }
    return;
  }

  // ---- TTS ----
  if (pathname === '/api/tts' && req.method === 'POST') {
    try {
      const { text, voice, slug: ttsSlug, voiceMode } = bodyCache;
      if (!text) throw new Error('缺少 text 参数');
      const requestedCloneProvider = String(
        bodyCache.ttsProvider || (voiceMode === 'cosyvoice' ? 'cosyvoice' : CLONE_TTS_PROVIDER)
      ).trim().toLowerCase();
      const strictCloneVoice = voiceMode === 'clone' || voiceMode === 'cosyvoice';

      // TTS 前剥掉 AI 可能学的"语音"前缀
      const ttsText = cleanTextForTTS(text.replace(/^\[?语音\]?\s*[:：]?\s*/g, '')) || text;
      const voicePlan = buildVoicePerformance(ttsText, ttsSlug);

      // 1. 优先匹配预录语音包
      if (ttsSlug) {
        const prerecorded = matchPrerecordedVoice(ttsSlug, text);
        if (prerecorded) {
          res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': prerecorded.length, 'Cache-Control': 'no-cache' });
          res.end(prerecorded);
          return;
        }
      }

      // 2. 优先克隆语音（如果已训练声音模型）
      if (ttsSlug) {
        const voiceModelPath = path.join(ECHOES_DIR_ROOT, ttsSlug, 'data', 'voice_model', 'reference.wav');
        if (fs.existsSync(voiceModelPath)) {
          const os = require('os');
          const outPath = path.join(os.tmpdir(), 'tts_clone_' + Date.now() + '.wav');
          const instruct = getEmotionInstruct(ttsText, ttsSlug);
          const useCosyVoice = requestedCloneProvider === 'cosyvoice' && ttsSlug === 'guabao';
          const finish = (err, providerUsed = useCosyVoice ? 'cosyvoice' : 'qwen', voiceMetadata = null) => {
            if (!err && fs.existsSync(outPath)) {
              try {
                const audio = readFile(outPath);
                if (audio && audio.length > 0) {
                  const headers = {
                    'Content-Type': 'audio/wav',
                    'Content-Length': audio.length,
                    'Cache-Control': 'no-cache',
                    'X-TTS-Provider': providerUsed,
                    'X-TTS-Mood': voiceMetadata?.mood || voicePlan.mood || 'gentle',
                  };
                  if (Number.isFinite(Number(voiceMetadata?.speed))) headers['X-TTS-Speed'] = String(voiceMetadata.speed);
                  if (voiceMetadata?.reference) headers['X-TTS-Reference'] = path.basename(String(voiceMetadata.reference));
                  if (Number.isFinite(Number(voiceMetadata?.breathCount))) {
                    headers['X-TTS-Breath-Count'] = String(voiceMetadata.breathCount);
                  }
                  if (Number.isFinite(Number(voiceMetadata?.prosody?.target_syllables_per_second))) {
                    headers['X-TTS-Target-Syllables-Per-Second'] = String(voiceMetadata.prosody.target_syllables_per_second);
                  }
                  if (voiceMetadata?.prosody?.fingerprint_version) {
                    headers['X-TTS-Prosody-Fingerprint'] = String(voiceMetadata.prosody.fingerprint_version);
                  }
                  if (voiceMetadata?.prosody?.rate_source) {
                    headers['X-TTS-Prosody-Rate-Source'] = String(voiceMetadata.prosody.rate_source);
                  }
                  if (voiceMetadata?.prosody?.text_length_bucket) {
                    headers['X-TTS-Text-Length-Bucket'] = String(voiceMetadata.prosody.text_length_bucket);
                  }
                  if (Number.isFinite(Number(voiceMetadata?.prosody?.emotion_evidence_files))) {
                    headers['X-TTS-Emotion-Evidence-Files'] = String(voiceMetadata.prosody.emotion_evidence_files);
                  }
                  if (Number.isFinite(Number(voiceMetadata?.prosody?.breath_group_units))) {
                    headers['X-TTS-Breath-Group-Units'] = String(voiceMetadata.prosody.breath_group_units);
                  }
                  if (Number.isFinite(Number(voiceMetadata?.validation?.similarity))) {
                    headers['X-TTS-Text-Similarity'] = String(voiceMetadata.validation.similarity);
                  }
                  if (voiceMetadata?.validation?.rawTranscript) {
                    headers['X-TTS-Transcript'] = encodeURIComponent(voiceMetadata.validation.rawTranscript);
                  }
                  res.writeHead(200, headers);
                  res.end(audio);
                } else if (strictCloneVoice) {
                  res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ error: 'clone_tts_failed', strictOriginalVoice: true }));
                } else {
                  fallbackEdgeTTS(voicePlan.text, voice, res);
                }
              } catch (e) {
                if (strictCloneVoice) {
                  res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ error: 'clone_tts_failed', strictOriginalVoice: true }));
                } else {
                  fallbackEdgeTTS(voicePlan.text, voice, res);
                }
              }
            } else {
              if (strictCloneVoice) {
                res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: 'clone_tts_failed', strictOriginalVoice: true }));
              } else {
                // 克隆失败，回退 edge-tts
                fallbackEdgeTTS(voicePlan.text, voice, res);
              }
            }
            try { fs.unlinkSync(outPath); } catch (e) {}
          };
          synthesizeManagedCloneAudio({
            slug: ttsSlug,
            text: voicePlan.text,
            outputPath: outPath,
            instruct: voicePlan.instruct || instruct,
            preferredProvider: requestedCloneProvider,
            fast: false,
            timeoutMs: 180000,
          }, (err, managedResult) => finish(err, managedResult?.providerId, managedResult));
          return;
        }
      }

      if (strictCloneVoice) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'voice_model_not_trained', strictOriginalVoice: true }));
        return;
      }

      fallbackEdgeTTS(voicePlan.text, voice, res);
      return;
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

function fallbackEdgeTTS(text, voice, res) {
  const { execFile } = require('child_process');
  const os = require('os');
  const scriptFile = path.join(os.tmpdir(), 'tts_' + Date.now() + '.py');
  const audioFile = path.join(os.tmpdir(), 'tts_out_' + Date.now() + '.mp3');
  const cleanText = text
    .replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{FE00}-\u{FE0F}]/gu, '')
    .replace(/\s+/g, ' ').replace(/[～～]+/g, '。').replace(/\bhh+\b/g, '').replace(/TT\s*/g, '').trim();
  if (!cleanText) { res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); res.end(''); return; }
  const voiceStyle = selectTTSStyle(text);
  const voiceName = voice || 'zh-CN-XiaoxiaoNeural';

  // Use Python Communicate API directly - no shell escaping issues
  const pyCode = [
    'import asyncio, edge_tts, sys',
    'async def main():',
    '  try:',
    '    c = edge_tts.Communicate(sys.argv[1], sys.argv[2], rate=sys.argv[3], pitch=sys.argv[4])',
    '    await c.save(sys.argv[5])',
    '    print("TTS_OK")',
    '  except Exception as e:',
    '    print("TTS_ERR " + str(e))',
    'asyncio.run(main())',
  ].join('\n');

  fs.writeFileSync(scriptFile, pyCode, 'utf-8');
  execFile(PYTHON_TTS, [scriptFile, cleanText, voiceName, voiceStyle.rate, voiceStyle.pitch, audioFile],
    { timeout: 30000, windowsHide: true, env: PYTHON_ENV }, (err, stdout) => {
    try { fs.unlinkSync(scriptFile); } catch (e) {}
    const out = (stdout || '').trim();
    if (err || out.includes('TTS_ERR')) {
      // Fallback: no rate/pitch
      const fbCode = [
        'import asyncio, edge_tts, sys',
        'async def main():',
        '  try:',
        '    c = edge_tts.Communicate(sys.argv[1], sys.argv[2])',
        '    await c.save(sys.argv[3])',
        '    print("TTS_OK")',
        '  except Exception as e:',
        '    print("TTS_ERR " + str(e))',
        'asyncio.run(main())',
      ].join('\n');
      const fbFile = path.join(os.tmpdir(), 'tts_fb_' + Date.now() + '.py');
      fs.writeFileSync(fbFile, fbCode, 'utf-8');
      execFile(PYTHON_TTS, [fbFile, cleanText, voiceName, audioFile],
        { timeout: 30000, windowsHide: true, env: PYTHON_ENV }, (err2, stdout2) => {
        try { fs.unlinkSync(fbFile); } catch (e) {}
        if (err2 || (stdout2 || '').includes('TTS_ERR')) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'TTS failed' }));
          return;
        }
        sendAudio();
      });
      return;
    }
    sendAudio();
  });

  function sendAudio() {
    const audio = readFile(audioFile);
    try { fs.unlinkSync(audioFile); } catch (e) {}
    if (audio) {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': audio.length, 'Cache-Control': 'no-cache' });
      res.end(audio);
    } else {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'no audio' }));
    }
  }
}

  // ---- TTS 语音列表 ----
  if (pathname === '/api/tts/voices') {
    const { execFile } = require('child_process');
    execFile(PYTHON_TTS, ['-m', 'edge_tts', '--list-voices'], { timeout: 10000, env: PYTHON_ENV }, (err, stdout) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '获取失败' }));
        return;
      }
      const voices = stdout.split('\n').filter(l => l.includes('zh-CN')).map(l => {
        const parts = l.trim().split(/\s+/);
        return { name: parts[0], gender: parts[1] || '未知' };
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ voices }));
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('未找到');
});
// WebSocket 升级
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/ws')) {
    const slug = url.searchParams.get('slug') || 'xiaoyu';
    const crypto = require('crypto');
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const ws = {
      send: (data) => {
        const buf = Buffer.from(data);
        const len = buf.length;
        const frame = Buffer.alloc(2 + (len < 126 ? 0 : 2) + len);
        frame[0] = 0x81; // text frame
        if (len < 126) { frame[1] = len; buf.copy(frame, 2); }
        else { frame[1] = 126; frame.writeUInt16BE(len, 2); buf.copy(frame, 4); }
        try { socket.write(frame); } catch(e) {}
      },
      close: () => { try { socket.end(); } catch(e) {} },
    };
    if (!wsClients[slug]) wsClients[slug] = new Set();
    wsClients[slug].add(ws);
    socket.on('close', () => { wsClients[slug]?.delete(ws); });
    socket.on('error', () => { wsClients[slug]?.delete(ws); });
    // 发送当前状态
    const st = getEmotionState(slug);
    ws.send(JSON.stringify({ type: 'state', mood: st.current, intensity: st.intensity, warmth: st.warmth, schedule: getScheduleStatus(slug).status }));
  } else {
    socket.destroy();
  }
});

server.listen(PORT, async () => {
  const timeCtx = buildTimeContext();

  // 启动时获取天气
  console.log('[天气] 正在获取天气数据...');
  await fetchWeather();

  // 为已有角色生成今日时间线（如果还没有）
  try {
    const charDirs = fs.readdirSync(ECHOES_DIR_ROOT);
    for (const slug of charDirs) {
      const metaPath = path.join(ECHOES_DIR_ROOT, slug, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      const eventPolicy = readCharacterMeta(slug).event_policy || {};
      if (eventPolicy.mode === 'grounded_low_frequency') continue;
      const existing = getDailyTimeline(slug);
      if (!existing) {
        console.log(`[时间线][${slug}] 今日时间线缺失，正在生成...`);
        generateDailyTimeline(slug).catch(() => {});
      }
    }
  } catch (e) {}

  // 每小时刷新天气
  setInterval(async () => {
    console.log('[天气] 定时刷新...');
    await fetchWeather();
  }, WEATHER_CACHE_TTL);

  // 每天早晨 6 点应用环境情绪扰动
  function scheduleEnvPerturbation() {
    const now = new Date();
    const next6am = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (now.getHours() >= 6 ? 1 : 0), 6, 0, 0);
    const ms = next6am.getTime() - now.getTime();
    setTimeout(() => {
      for (const slug of Object.keys(characterState)) {
        applyEnvPerturbation(slug);
        console.log(`[情绪][${slug}] 环境扰动已应用`);
      }
      setInterval(() => {
        for (const slug of Object.keys(characterState)) {
          applyEnvPerturbation(slug);
        }
      }, 24 * 60 * 60 * 1000);
    }, ms);
  }
  scheduleEnvPerturbation();

  // 每 30 分钟随机情绪扰动
  setInterval(() => {
    for (const slug of Object.keys(characterState)) {
      applyRandomPerturbation(slug);
    }
  }, 30 * 60 * 1000);

  // 启动时扫描待回复队列（角色已在线时补回）
  try {
    const charDirs2 = fs.readdirSync(ECHOES_DIR_ROOT);
    for (const slug of charDirs2) {
      const q = loadPendingQueue(slug);
      if (q.length > 0) {
        const schedule = getScheduleStatus(slug);
        if (schedule.status !== 'sleeping' && schedule.status !== 'nap') {
          console.log(`[待回][${slug}] 🔄 启动时发现 ${q.length} 条待回，正在补回...`);
          processPendingQueue(slug).then(n => n.length > 0 && console.log(`[待回][${slug}] ✅ 启动补回完成`));
        } else {
          console.log(`[待回][${slug}] ⏳ ${q.length} 条待回（当前 ${schedule.status}，等在线后补回）`);
        }
      }
    }
  } catch (e) {}

  // 每 10 分钟检查待回复队列
  setInterval(() => {
    try {
      const chars = fs.readdirSync(ECHOES_DIR_ROOT);
      for (const slug of chars) {
        const q = loadPendingQueue(slug);
        if (q.length === 0) continue;
        const schedule = getScheduleStatus(slug);
        if (schedule.status !== 'sleeping' && schedule.status !== 'nap') {
          console.log(`[待回][${slug}] ⏰ 定时发现 ${q.length} 条待回`);
          processPendingQueue(slug).catch(() => {});
        }
      }
    } catch (e) {}
  }, 10 * 60 * 1000);

  // 每天午夜刷新生活引擎 + 压缩上下文
  const now = new Date();
  const msToMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime();
  setTimeout(() => {
    lifeEngine.refreshEventPool && lifeEngine.refreshEventPool();
    // 生成新一天的时间线 + 压缩昨日对话
    for (const slug of Object.keys(characterState)) {
      generateDailyTimeline(slug).catch(e => console.warn(`[时间线][${slug}] 定时失败:`, e.message));
      compressDailyContext(slug).catch(e => console.warn(`[压缩][${slug}] 定时失败:`, e.message));
    }
    // 如果是周一，压缩上周
    if (new Date().getDay() === 1) {
      for (const slug of Object.keys(characterState)) {
        compressWeeklyContext(slug).catch(e => console.warn(`[压缩周][${slug}] 失败:`, e.message));
      }
    }
    setInterval(() => {
      lifeEngine.refreshEventPool && lifeEngine.refreshEventPool();
      for (const slug of Object.keys(characterState)) {
        generateDailyTimeline(slug).catch(() => {});
        saveMicroEvents(slug, generateMicroEvents(slug));
        compressDailyContext(slug).catch(() => {});
        if (new Date().getDay() === 1) {
          compressWeeklyContext(slug).catch(() => {});
        }
      }
    }, 24 * 60 * 60 * 1000);
  }, msToMidnight + 60000);

  console.log(`
  ╔══════════════════════════════════════════╗
  ║                                          ║
  ║   💕 灵犀 Chat v2                       ║
  ║                                          ║
  ║   http://localhost:${PORT}                  ║
  ║                                          ║
  ║   📅 ${timeCtx.fullDate} ${timeCtx.dayOfWeek} ${timeCtx.time}        ║
  ║   🌤 天气: ${weatherCache ? weatherCache.temp + '°C ' + weatherCache.weatherDesc : '获取中...'}      ║
  ║                                          ║
  ║   ✨ 新功能:                              ║
  ║   ⏰ 时间感知 ✅                          ║
  ║   🌤 天气感知 ✅                          ║
  ║   🖼 用户头像 ✅                          ║
  ║   💌 AI主动消息 ✅                        ║
  ║   💤 自然对话结束 ✅                      ║
  ║   🔄 记忆学习 (${MEMORY_EXTRACT_INTERVAL}条/次) ✅              ║
  ║                                          ║
  ╚══════════════════════════════════════════╝
  `);
});
