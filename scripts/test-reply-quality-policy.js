const assert = require('assert');

const { createReplyQualityPolicy } = require('../server/services/reply-quality-policy');

function createPolicy() {
  return createReplyQualityPolicy({
    loadLanguageFingerprint: () => ({
      fingerprint: {
        runtime_limits: {
          hard_soft_cap_chars: 24,
          max_ellipsis_per_message: 1,
          max_wave_per_message: 1,
        },
      },
      cards: {
        calm: { target_chars: [4, 14], soft_max_chars: 14 },
        food: { target_chars: [5, 11], soft_max_chars: 14 },
      },
    }),
    loadStyleRuntime: () => ({ recent_openers: ['刚瘫着呢'], recent_exact_replies: ['你想得美'] }),
    detectStyleCardKey: query => /吃|饭/.test(query) ? 'food' : 'calm',
    isMemoryRecallQuery: query => /记得|以前/.test(query),
    isLiveNicknameRequest: query => /叫我|喊我/.test(query) && !/以前|记得/.test(query),
  });
}

function run() {
  const policy = createPolicy();
  const memory = policy.evaluate(
    'guabao',
    '你记得我以前怎么叫你吗',
    'calm',
    '当然记得，你叫我学姐、姐姐，后面还给我起了好多名字，瓜包、小瓜、瓜瓜，还有小面包之类的',
    { memoryLocked: true },
  );
  assert.strictEqual(memory.pass, false, '有证据的回忆也要执行长度门禁');
  assert(memory.reasons.some(reason => reason.includes('回忆回复')));
  assert(memory.reasons.some(reason => reason.includes('列举过多')));
  assert.deepStrictEqual(memory.target, [8, 24]);

  const eventMemory = policy.evaluate(
    'guabao',
    '你记得我们第一次聊什么吗',
    'calm',
    '记得，6月30号加微信时我们互相介绍了年级专业，你还叫我学姐',
    { memoryLocked: true },
  );
  assert.strictEqual(eventMemory.pass, false, '事件回忆也要遵守统一的24字上限');
  assert(eventMemory.reasons.some(reason => reason.includes('上限24字')));

  const repeatedOpener = policy.evaluate('guabao', '在干嘛', 'calm', '刚瘫着呢');
  assert.strictEqual(repeatedOpener.pass, false, '正式回复需要避免紧接着复用近期开头');
  assert(repeatedOpener.reasons.some(reason => reason.includes('连续重复开头')));

  const food = policy.evaluate('guabao', '这顿准备吃啥呀', 'calm', '刚吃了烧鸭饭，还想着等会儿啾两根薯条');
  assert.strictEqual(food.pass, false, '食物闲聊要使用场景短句上限');
  assert(food.reasons.some(reason => reason.includes('当前硬上限16字')));

  const affection = policy.evaluate('guabao', '你喜欢我吗', 'calm', '喜欢呀，不然怎么会一直跟你聊天');
  assert.strictEqual(affection.pass, false, '随口感情试探需要保持短回复');
  assert(affection.reasons.some(reason => reason.includes('超过14字')));

  const boundaryJargon = policy.evaluate('guabao', '我可以当你男朋友吗', 'calm', '不行，你越界了');
  assert.strictEqual(boundaryJargon.pass, false, '随口感情试探不能使用分析式边界词');

  const repeatedExact = policy.evaluate('guabao', '以后我养你', 'calm', '你想得美');
  assert.strictEqual(repeatedExact.pass, false, '近期完整回复不能原样复用');
  assert(repeatedExact.reasons.some(reason => reason.includes('原样重复')));

  const specialNickname = policy.evaluate('guabao', '叫我爸爸', 'calm', '？叫啥呢');
  assert.strictEqual(specialNickname.pass, false, '明确特殊称呼请求不能装作没听懂');

  const affectionConfusion = policy.evaluate('guabao', '要不要和我在一起', 'calm', '你在说什么呀');
  assert.strictEqual(affectionConfusion.pass, false, '明确感情试探不能装作没听懂');

  const supportEllipsis = policy.evaluate('guabao', '学弟可以养你吗', 'calm', '我天，这话说的…');
  assert.strictEqual(supportEllipsis.pass, false, '普通照顾邀约不使用省略号');

  console.log('reply quality policy: PASS');
}

run();
