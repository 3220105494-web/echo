const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createConversationInbox,
  createDeliverySession,
  createReplyPlan,
  splitIntentUnits,
} = require('../server/features/natural-conversation-flow');
const { createCharacterMemoryRepository } = require('../server/repositories/character-memory-repository');
const browserFlow = require('../assets/natural-conversation-flow');

function sequenceRandom(values, fallback = 0.5) {
  let index = 0;
  return () => (index < values.length ? values[index++] : fallback);
}

// 连续输入：每条立即进入收件箱，修订号逐条增长，不能因正在生成而丢失。
let now = 1_000;
const inbox = createConversationInbox({ now: () => now, random: () => 0 });
for (let index = 1; index <= 8; index += 1) {
  const result = inbox.receive({ id: `u-${index}`, text: `第${index}条`, timestamp: now });
  assert.equal(result.accepted, true);
  now += 100;
}
assert.equal(inbox.snapshot().revision, 8);
assert.deepEqual(inbox.snapshot().messages.map(item => item.id), [
  'u-1', 'u-2', 'u-3', 'u-4', 'u-5', 'u-6', 'u-7', 'u-8',
]);
assert.equal(inbox.receive({ id: 'u-8', text: '重复投递', timestamp: now }).accepted, false);
assert.equal(inbox.snapshot().messages.length, 8);
assert.deepEqual(splitIntentUnits('哇！真的假的！恭喜恭喜！'), ['哇！', '真的假的！', '恭喜恭喜！']);

// 明确表示“还没说完”时，等待窗口要拉长。
const continuation = inbox.receive({ id: 'u-9', text: '等下，我还有', timestamp: now });
assert(continuation.dueAt - now >= 6_000);

// 兴奋状态允许自然连发超过三条；运行时熔断只在第十二条生效。
const eightUnits = Array.from({ length: 8 }, (_, index) => `短句${index + 1}`).join('\n\n');
const excitedPlan = createReplyPlan({
  reply: eightUnits,
  mood: 'excited',
  random: () => 0,
});
assert.equal(excitedPlan.bubbles.length, 8);
assert(excitedPlan.bubbles.every(item => item.delayMs >= 250 && item.delayMs <= 650));

const thirteenUnits = Array.from({ length: 13 }, (_, index) => `消息${index + 1}`).join('\n\n');
assert.equal(createReplyPlan({ reply: thirteenUnits, mood: 'excited', random: () => 0 }).bubbles.length, 12);

// 相同内容在不同情绪下，气泡数量和节奏要有可观察差异。
const emotionalUnits = ['真的吗', '我刚看到', '有点想笑', '你再说一遍', '快点嘛'].join('\n\n');
const excited = createReplyPlan({
  reply: emotionalUnits,
  mood: 'excited',
  random: sequenceRandom([0.5, 0.5, 0.5, 0.5, 0.5]),
});
const tired = createReplyPlan({
  reply: emotionalUnits,
  mood: 'tired',
  random: sequenceRandom([0.5, 0.5, 0.5, 0.5, 0.5]),
});
assert(excited.bubbles.length > tired.bubbles.length);
assert(excited.bubbles[0].delayMs < tired.bubbles[0].delayMs);

// 发送到第二条时用户插话，已发内容保留，第三条起全部取消。
const delivery = createDeliverySession({ revision: 9, plan: excitedPlan });
assert.equal(delivery.next(9).bubble.text, '短句1');
assert.equal(delivery.next(9).bubble.text, '短句2');
const interrupted = delivery.next(10);
assert.equal(interrupted.cancelled, true);
assert.equal(delivery.status().deliveredCount, 2);
assert.equal(delivery.status().remainingCount, 0);

// 浏览器控制器也允许请求进行中继续输入，并立即抬高修订号。
const browserController = browserFlow.createController({
  setTimer: () => 1,
  clearTimer: () => {},
  random: () => 0,
});
assert.equal(browserController.receive({ id: 'browser-1', content: '第一条' }).accepted, true);
assert.equal(browserController.receive({ id: 'browser-2', content: '第二条' }).accepted, true);
assert.equal(browserController.snapshot().revision, 2);
assert.equal(browserController.snapshot().messages.length, 2);

// 持久化采用消息 ID 去重，给未来桌面端和微信共用同一账本。
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-flow-'));
try {
  const repository = createCharacterMemoryRepository({ rootDir: tempRoot, logger: { warn() {} } });
  const first = repository.appendMessages('guabao', [
    { id: 'm-1', role: 'user', content: '一' },
    { id: 'm-2', role: 'user', content: '二' },
  ]);
  assert.equal(first.appended, 2);
  const second = repository.appendMessages('guabao', [
    { id: 'm-2', role: 'user', content: '二（重复）' },
    { id: 'm-3', role: 'assistant', content: '三' },
  ]);
  assert.equal(second.appended, 1);
  assert.deepEqual(repository.loadMessages('guabao').map(item => item.id), ['m-1', 'm-2', 'm-3']);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log('natural conversation flow: PASS');
