const assert = require('assert');

const { createQualityGateFallback } = require('../server/services/quality-gate-fallback');

function run() {
  const recall = createQualityGateFallback({
    dialogueAct: 'recall',
    userMessage: '你记得我以前怎么叫你吗',
    recentReplies: [],
  });
  assert(recall.length > 0 && recall.length <= 24);
  assert(!/当然记得|上次你/.test(recall), '终端回退不能在证据校验失败后继续声称记得');

  const nickname = createQualityGateFallback({
    dialogueAct: 'request',
    userMessage: '叫我老公试试',
    recentReplies: ['不叫'],
  });
  assert.notStrictEqual(nickname, '不叫');
  assert(nickname.length <= 8);

  const activity = createQualityGateFallback({
    dialogueAct: 'casual',
    userMessage: '你这会儿忙什么',
    candidate: '刚瘫着呢，准备卸妆去',
    issues: ['reply_policy:连续重复开头“刚瘫着呢”'],
    recentReplies: [],
  });
  assert.strictEqual(activity, '准备卸妆去');

  const conciseRecall = createQualityGateFallback({
    dialogueAct: 'recall',
    userMessage: '你还记得我上次说的那件事吗',
    candidate: '我记得呀，那次是我准备出门吃寿喜烧，你说自己煮寿喜锅',
    issues: ['reply_policy:回忆回复26字，上限24字'],
  });
  assert.strictEqual(conciseRecall, '那次是我准备出门吃寿喜烧，你说自己煮寿喜锅');

  const conciseAffection = createQualityGateFallback({
    dialogueAct: 'casual',
    userMessage: '你喜欢我吗',
    candidate: '喜欢呀\n\n不然怎么会一直跟你聊天',
    issues: ['reply_policy:随口感情试探回复超过14字'],
  });
  assert.strictEqual(conciseAffection, '喜欢呀');

  const conciseNames = createQualityGateFallback({
    dialogueAct: 'recall',
    userMessage: '你记得我以前怎么叫你吗',
    candidate: '学姐姐姐、瓜包小瓜瓜瓜',
    issues: ['reply_policy:称呼回忆列举过多'],
  });
  assert.strictEqual(conciseNames, '你叫过我学姐、姐姐、瓜包');

  const supportVariety = createQualityGateFallback({
    dialogueAct: 'casual',
    userMessage: '学弟可以养你吗',
    candidate: '你想得美',
    issues: ['reply_policy:近期回复原样重复'],
    recentReplies: ['你想得美'],
  });
  assert.strictEqual(supportVariety, '真的假的');

  console.log('quality gate fallback: PASS');
}

run();
