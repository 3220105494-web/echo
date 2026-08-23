const assert = require('assert');
const {
  CIRCUIT_BREAKER_BUBBLES,
  EMOTION_PROFILES,
  createReplyPlan,
} = require('../server/features/natural-conversation-flow');

function seededRandom(seed) {
  let state = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

const moods = Object.keys(EMOTION_PROFILES);
const totals = Object.fromEntries(moods.map(mood => [mood, { turns: 0, bubbles: 0, maximum: 0 }]));
let circuitBreakerTrips = 0;
let emptyPlans = 0;

for (let turn = 0; turn < 500; turn += 1) {
  const mood = moods[turn % moods.length];
  const cycle = Math.floor(turn / moods.length);
  const unitCount = 1 + ((cycle * 5 + 3) % 8);
  const reply = Array.from({ length: unitCount }, (_, index) => {
    const variants = ['真的假的', '我刚看到', '你继续说', '然后呢', '有点好笑', '快点嘛', '我听着', '咋回事'];
    return variants[(turn + index) % variants.length];
  }).join('\n\n');
  const plan = createReplyPlan({ reply, mood, random: seededRandom(20260823 + turn) });
  if (!plan.bubbles.length) emptyPlans += 1;
  if (plan.circuitBreaker) circuitBreakerTrips += 1;
  assert(plan.bubbles.length >= 1);
  assert(plan.bubbles.length <= CIRCUIT_BREAKER_BUBBLES);
  assert(plan.bubbles.every(item => item.text && item.delayMs > 0));
  assert(plan.bubbles.every(item => ['response', 'supplement', 'question', 'emotional_aside'].includes(item.semanticRole)));
  totals[mood].turns += 1;
  totals[mood].bubbles += plan.bubbles.length;
  totals[mood].maximum = Math.max(totals[mood].maximum, plan.bubbles.length);
}

const report = Object.fromEntries(Object.entries(totals).map(([mood, value]) => [mood, {
  turns: value.turns,
  averageBubbles: Number((value.bubbles / value.turns).toFixed(2)),
  maximumBubbles: value.maximum,
}]));

assert.equal(emptyPlans, 0);
assert.equal(circuitBreakerTrips, 0);
assert(report.excited.averageBubbles > report.tired.averageBubbles);
assert(report.coquettish.averageBubbles > report.sad.averageBubbles);

console.log(JSON.stringify({ turns: 500, circuitBreakerTrips, report }, null, 2));
console.log('natural conversation flow simulation: PASS');
