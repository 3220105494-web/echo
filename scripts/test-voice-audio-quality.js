'use strict';

const assert = require('assert/strict');
const { countSpokenUnits, evaluateVoiceDuration } = require('../server/services/voice-audio-quality');

assert.equal(countSpokenUnits('馄饨和小菜'), 5);
assert.equal(countSpokenUnits('hello 小瓜'), 3);

assert.equal(evaluateVoiceDuration({
  text: '你今天怎么这么会说话呀，听得我都笑了。',
  durationSeconds: 0.36,
  targetSyllablesPerSecond: 3.51,
}).accepted, false, 'collapsed CosyVoice output must be rejected');

assert.equal(evaluateVoiceDuration({
  text: '刚下班回来，躺着歇一会儿呢。',
  durationSeconds: 11.9,
  targetSyllablesPerSecond: 3.36,
}).accepted, false, 'stretched CosyVoice output must be rejected');

assert.equal(evaluateVoiceDuration({
  text: '我今天下班以后先去买了点吃的，然后回家收拾了一下，结果直播差点迟到了',
  durationSeconds: 8.12,
  targetSyllablesPerSecond: 3.23,
}).accepted, true, 'natural long output should pass');

console.log('voice audio quality: PASS');
