const assert = require('assert');
const fs = require('fs');
const path = require('path');

const file = path.join(
  __dirname,
  '..',
  '.claude',
  'skills',
  'echo',
  'echoes',
  'guabao',
  'knowledge',
  'chats',
  'distilled',
  'memory-cards.json',
);
const cards = JSON.parse(fs.readFileSync(file, 'utf8')).cards;
const firstMeeting = cards.find(card => card.id === 'first_meeting_2026');
assert(firstMeeting, '首次聊天需要独立的证据卡');
assert(firstMeeting.required_groups.some(group => group.includes('互相介绍')));
assert(firstMeeting.required_groups.some(group => group.includes('学姐')));

const names = cards.find(card => card.id === 'user_names_for_guabao');
assert(!/至少列出六个/.test(names.answer_guidance), '称呼回忆不能强制念长清单');

const sukiyaki = cards.find(card => card.id === 'sukiyaki_direction');
assert(sukiyaki.aliases.includes('上次说想吃什么'));

console.log('guabao memory assets: PASS');
