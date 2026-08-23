const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { validateHumanLensSuite } = require('../server/evaluation/human-lens-harness');

const suitePath = path.join(
  __dirname,
  '..',
  'evaluation',
  'human-lens',
  'suites',
  'guabao-locked-text-v1.json',
);

const suite = JSON.parse(fs.readFileSync(suitePath, 'utf8'));
const result = validateHumanLensSuite(suite, { requireLocked: true, minimumCases: 40 });

assert.strictEqual(result.locked, true);
assert.strictEqual(result.caseCount, 40);
assert.strictEqual(result.embeddedOutputCount, 0, '锁定输入集不能保存候选回复');
assert.strictEqual(result.fixedReplyFieldCount, 0, '锁定输入集不能保存固定答案字段');
assert(result.categoryCounts.naturalness >= 5);
assert(result.categoryCounts.emotion >= 5);
assert(result.categoryCounts.memory >= 5);
assert(result.categoryCounts['life-continuity'] >= 5);
assert(Object.values(result.metamorphicGroupCounts).every(count => count >= 5));

console.log('human lens locked suite: PASS');
