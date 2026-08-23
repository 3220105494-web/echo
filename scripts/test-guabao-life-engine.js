const assert = require('assert');
const path = require('path');

const engine = require(path.join('..', '.claude', 'skills', 'echo', 'tools', 'life_engine.js'));

const profilePath = path.join(
  __dirname,
  '..',
  '.claude',
  'skills',
  'echo',
  'echoes',
  'guabao',
  'knowledge',
  'life',
  'life-profile.json'
);

function statusAt(iso, hour, minute = 0) {
  return engine.getCharacterLifeStatus({
    slug: 'guabao',
    profilePath,
    date: iso,
    hour,
    minute,
  });
}

const morning = statusAt('2026-08-23T09:00:00+08:00', 9);
assert(morning, '瓜包生活配置应能读取');
assert.strictEqual(morning.activityConfidence, 'simulated_daily_rotation');
assert(morning.stableFacts.some(item => item.text.includes('银行法务岗位')));

const duty = statusAt('2026-08-23T19:00:00+08:00', 19);
assert.strictEqual(duty.activityConfidence, 'recurring_schedule_inference');
assert(duty.currentActivity.includes('胡闹厨房值班'));
assert.strictEqual(duty.activityMood, 'playful');

const live = statusAt('2026-08-23T21:30:00+08:00', 21, 30);
assert.strictEqual(live.activityConfidence, 'recurring_schedule_inference');
assert(live.currentActivity.includes('小红书直播'));
assert.strictEqual(live.activityMood, 'playful');
assert.strictEqual(live.ambientEvent, null, '直播时段不应叠加额外生活事件');

const afterLive = statusAt('2026-08-24T00:30:00+08:00', 0, 30);
assert(afterLive.currentActivity.includes('下播'));
assert.strictEqual(afterLive.activityMood, 'relieved');

const dinners = new Set();
for (let day = 1; day <= 12; day += 1) {
  const iso = `2026-09-${String(day).padStart(2, '0')}T18:00:00+08:00`;
  dinners.add(statusAt(iso, 12).meals['晚餐']);
}
assert.strictEqual(dinners.size, 12, '晚餐应按日期轮换，12天内不重复');

const sparseEvents = [];
for (let day = 1; day <= 40; day += 1) {
  const date = new Date('2026-09-01T15:00:00+08:00');
  date.setDate(date.getDate() + day - 1);
  const status = statusAt(date.toISOString(), 15);
  if (status.ambientEvent) sparseEvents.push(status.ambientEvent);
}
assert(sparseEvents.length >= 3, '40天内应能触发若干条有依据的生活事件');
assert(sparseEvents.length < 24, '生活事件不能接近每天触发');
assert(sparseEvents.every(event => event.source && event.confidence === 'grounded_low_frequency_simulation'));

const context = engine.buildCharacterLifeContext({
  slug: 'guabao',
  profilePath,
  date: '2026-08-23T21:30:00+08:00',
  hour: 21,
  minute: 30,
});
assert(context.context.includes('角色生活状态'));
assert(context.context.includes('毕业后的工作空档与内容创作期'));
assert(context.context.includes('低频生活事件'));
assert(context.context.includes('没有实时核验'));
assert(context.context.includes('不写入永久事实记忆'));

assert.strictEqual(engine.getCharacterLifeStatus({ slug: 'missing-character' }), null);

console.log('guabao life engine: PASS');
