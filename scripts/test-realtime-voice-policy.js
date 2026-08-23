const assert = require('assert');

const {
  createBackchannelPolicy,
  splitIntoBreathGroups,
} = require('../server/audio/realtime-conversation-policy');

function run() {
  const short = splitIntoBreathGroups('嗯我听着呢');
  assert.deepEqual(short, ['嗯我听着呢']);

  const longText = '我今天下班以后先去买了点吃的，然后回家收拾了一下，结果直播差点迟到了';
  const groups = splitIntoBreathGroups(longText, { maxUnits: 16 });
  assert(groups.length >= 3, '长句需要拆成多个自然呼吸组');
  assert.equal(groups.join(''), longText, '分组不能修改正文');
  assert(groups.every(group => Array.from(group.replace(/[，。！？；、]/g, '')).length <= 20));

  let now = 10_000;
  const disabled = createBackchannelPolicy({ random: () => 0 });
  assert.equal(
    disabled.consider({ turnId: 'disabled', speakingMs: 12000, pauseMs: 480, utteranceComplete: false }),
    null,
    '当前消息模式必须关闭监听音',
  );
  const policy = createBackchannelPolicy({
    enabled: true,
    now: () => now,
    random: () => 0,
    cooldownMs: 8_000,
    minSpeakingMs: 2500,
    probability: 1,
  });
  assert.equal(policy.consider({ turnId: 'a', speakingMs: 1200, pauseMs: 420, utteranceComplete: false }), null);
  assert.equal(policy.consider({ turnId: 'a', speakingMs: 3200, pauseMs: 180, utteranceComplete: false }), null);
  assert.equal(policy.consider({ turnId: 'a', speakingMs: 3200, pauseMs: 420, utteranceComplete: true }), null);
  assert.deepEqual(
    policy.consider({ turnId: 'a', speakingMs: 3200, pauseMs: 420, utteranceComplete: false }),
    { text: '嗯', kind: 'listening', duckingDb: -7 },
  );

  const restrained = createBackchannelPolicy({
    enabled: true,
    now: () => now,
    random: () => 0.95,
  });
  assert.equal(
    restrained.consider({ turnId: 'quiet', speakingMs: 9000, pauseMs: 480, utteranceComplete: false }),
    null,
    '自然监听音必须保留不触发的概率',
  );
  assert.equal(policy.consider({ turnId: 'a', speakingMs: 5200, pauseMs: 460, utteranceComplete: false }), null, '一轮最多一次');
  now += 9_000;
  assert.deepEqual(
    policy.consider({ turnId: 'b', speakingMs: 4200, pauseMs: 500, utteranceComplete: false }),
    { text: '嗯', kind: 'listening', duckingDb: -7 },
  );

  console.log('realtime voice policy: PASS');
}

run();
