const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createChatTrace } = require('../server/core/chat-trace');
const { createLlmProvider } = require('../server/providers/llm-provider');
const { createCharacterMemoryRepository } = require('../server/repositories/character-memory-repository');
const { createEmotionEngine } = require('../server/services/emotion-engine');
const { createReplyQualityPolicy } = require('../server/services/reply-quality-policy');
const { createVoicePlanner } = require('../server/services/voice-planner');

function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-phase1-'));
  const slug = 'test-character';
  const characterDir = path.join(tempRoot, slug);
  fs.mkdirSync(path.join(characterDir, 'knowledge', 'chats', 'distilled'), { recursive: true });
  fs.writeFileSync(path.join(characterDir, 'meta.json'), JSON.stringify({
    name: '测试角色',
    strict_grounding: true,
    emotion_policy: { minimum_turns_per_mood: 0 },
    voice_profile: { pause_style: 'subtle' },
  }), 'utf-8');
  fs.writeFileSync(path.join(characterDir, 'persona.md'), '# 测试角色', 'utf-8');
  fs.writeFileSync(path.join(characterDir, 'data-placeholder'), '', 'utf-8');
  fs.writeFileSync(
    path.join(characterDir, 'knowledge', 'chats', 'distilled', 'memory-cards.json'),
    JSON.stringify({ cards: [{ id: 'one', aliases: ['测试'] }] }),
    'utf-8',
  );

  const repository = createCharacterMemoryRepository({ rootDir: tempRoot });
  assert.equal(repository.readMeta(slug).name, '测试角色');
  assert.equal(repository.readText(slug, 'persona.md'), '# 测试角色');
  repository.saveMessages(slug, [{ role: 'user', content: '你好' }]);
  assert.equal(repository.loadMessages(slug)[0].content, '你好');
  assert.equal(repository.loadMemoryCards(slug)[0].id, 'one');

  const traceFile = path.join(tempRoot, 'logs', 'trace.jsonl');
  const trace = createChatTrace({ filePath: traceFile });
  assert.equal(trace.append({ stage: 'contract-test', slug }), true);
  const traceEntry = JSON.parse(fs.readFileSync(traceFile, 'utf-8').trim());
  assert.equal(traceEntry.stage, 'contract-test');
  assert.ok(traceEntry.at);

  let fakeNow = 1_000_000_000;
  const emotion = createEmotionEngine({
    getRootDir: () => tempRoot,
    readMeta: value => repository.readMeta(value),
    random: () => 0,
    now: () => fakeNow,
    currentDate: () => new Date('2026-08-03T08:00:00+08:00'),
  });
  assert.equal(emotion.getDominantMood(slug), 'calm');
  assert.equal(emotion.update(slug, '我好开心').current, 'happy');
  fakeNow += 30 * 60 * 1000;
  emotion.applyRandom(slug);
  assert.ok(emotion.EMOTIONS.includes(emotion.getDominantMood(slug)));

  const voicePlanner = createVoicePlanner({
    readMeta: value => repository.readMeta(value),
    getMood: value => emotion.getDominantMood(value),
    normalizePunctuation: value => value.trim(),
    compactFastText: value => String(value).slice(0, 6),
    random: () => 0.9,
  });
  const performance = voicePlanner.build('今天好开心', slug);
  assert.equal(performance.mood, 'coquettish');
  assert.ok(performance.instruct.includes('自然声线'));
  assert.ok(!performance.text.includes('……'));
  assert.equal(voicePlanner.detectMood('我服了 你整天想什么呢', slug), 'annoyed');
  assert.equal(voicePlanner.detectMood('想得美', slug), 'playful');
  assert.equal(voicePlanner.detectMood('刚下班回来，瘫着呢', slug), 'tired');
  assert.ok(voicePlanner.build('我服了 你整天想什么呢', slug).instruct.includes('嘴硬'));
  assert.equal(voicePlanner.buildFast('这是一个很长的语音测试', slug).text.length, 6);

  const profile = {
    cards: { calm: { soft_max_chars: 8, target_chars: [2, 8] } },
    fingerprint: { runtime_limits: { hard_soft_cap_chars: 10, max_ellipsis_per_message: 1, max_wave_per_message: 0 } },
  };
  const quality = createReplyQualityPolicy({
    loadLanguageFingerprint: () => profile,
    loadStyleRuntime: () => ({ recent_openers: [], recent_exact_replies: [] }),
    detectStyleCardKey: () => 'calm',
    isLiveNicknameRequest: query => /叫我爸爸/.test(query),
    random: () => 0,
  });
  assert.equal(quality.evaluate(slug, '你好', 'calm', '短回复').pass, true);
  assert.equal(quality.evaluate(slug, '你好', 'calm', '这是一条明显超过长度限制的回复').pass, false);
  assert.equal(quality.semanticFallback(slug, '叫我爸爸', '我没听懂你是什么意思'), '不叫');

  const deepseek = createLlmProvider({ env: {}, defaultProvider: 'deepseek' });
  assert.equal(deepseek.status().ready, false);
  assert.deepEqual(deepseek.status().missing, ['DEEPSEEK_API_KEY']);
  const doubao = createLlmProvider({ env: { DOUBAO_API_KEY: 'test', DOUBAO_MODEL: 'test-model' }, defaultProvider: 'doubao' });
  assert.equal(doubao.status().ready, true);
  assert.equal(doubao.status().model, 'test-model');

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Phase 1 architecture contract tests passed.');
}

try {
  run();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
