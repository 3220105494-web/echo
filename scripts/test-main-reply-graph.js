const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCharacterMemoryRepository } = require('../server/repositories/character-memory-repository');
const { createReplyRuntime } = require('../server/graphs/reply-graph');
const { ensureNovelReply, maximumRecentSimilarity } = require('../server/services/semantic-novelty');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8');
}

function createCharacter(root, slug, food) {
  writeJson(path.join(root, slug, 'meta.json'), { name: slug, slug });
  writeJson(path.join(root, slug, 'knowledge', 'chats', 'distilled', 'memory-cards.json'), {
    cards: [
      {
        id: `${slug}-birthday`,
        aliases: ['生日', '小寿星'],
        summary: `${slug}的生日事实`,
        facts: [`喜欢${food}`, '被叫过小寿星'],
        direction: `事实属于${slug}`,
        required_groups: [[food], ['小寿星']],
        response_constraints: ['只说当前角色事实'],
      },
      {
        id: 'guabao_names_for_user',
        aliases: ['叫我', '爸爸'],
        summary: '历史上叫过对方学弟',
        facts: ['历史称呼是学弟'],
        requires_intent: true,
        intent_patterns: ['叫我'],
      },
    ],
  });
  writeJson(path.join(root, slug, 'data', 'imported_history.json'), [
    { role: 'user', content: `${slug}生日喜欢${food}`, timestamp: 1000 },
  ]);
}

async function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-main-graph-'));
  const checkpointPath = path.join(tempRoot, 'reply.sqlite');
  let runtime = null;
  try {
    createCharacter(tempRoot, 'alpha', '草莓蛋糕');
    createCharacter(tempRoot, 'beta', '芒果蛋糕');
    const repository = createCharacterMemoryRepository({ rootDir: tempRoot });
    let modelCalls = 0;
    const rewriteVariants = ['说吧', '咋啦', '嗯哼', '你讲', '然后呢'];
    runtime = createReplyRuntime({
      repository,
      checkpointPath,
      generateReply: async (state, { rewrite }) => {
        modelCalls++;
        if (state.memoryPlan?.reason === 'ambiguous_recall') return '你说哪件呀';
        if (state.requestId === 'ack-context') {
          return rewrite ? '那当然' : '哎呀 别老盯着我看啦';
        }
        if (state.requestId === 'fragment-ack') {
          return rewrite ? '好滴' : '笑鼠 明';
        }
        if (state.requestId === 'dangling-followup') {
          return rewrite ? '那我以后多哄你' : '好好好 我坏我坏 你对';
        }
        if (state.requestId === 'retry-twice') {
          return rewrite && state.rewriteCount >= 1 ? '好了' : '这条回复依然超过了允许的长度所以必须继续重写';
        }
        if (state.requestId === 'punctuation-only') return '？';
        if (state.dialogueAct === 'recall') {
          if (!rewrite) return '当然记得';
          return state.characterId === 'alpha' ? '草莓蛋糕，小寿星' : '芒果蛋糕，小寿星';
        }
        if (rewrite) {
          const index = Number(state.requestId.match(/(\d+)$/)?.[1] || 0);
          return rewriteVariants[index % rewriteVariants.length];
        }
        if (state.requestId.startsWith('repeat-')) return '在呀';
        if (state.dialogueAct === 'followup') return '就刚说的呀';
        return `好呀${state.requestId.split('-').pop()}`;
      },
      validateReply: state => ({
        pass: [...state.draftReply].length <= 18,
        reasons: [...state.draftReply].length > 18 ? ['too_long'] : [],
      }),
      finalizeReply: (state, value) => {
        const repaired = /[a-z0-9\u3400-\u9fff]/i.test(value) ? value : '嗯？';
        return ensureNovelReply({
          candidate: repaired,
          recentReplies: state.messages.filter(message => message.role === 'assistant').map(message => message.content),
          dialogueAct: state.dialogueAct,
          userMessage: state.userMessage,
        });
      },
      retention: { maxAgeDays: 14, maxThreads: 25, cleanupEvery: 1 },
    });

    const summary = { casual: 0, context: 0, recall: 0, repeated: 0 };
    for (let index = 0; index < 30; index++) {
      const result = await runtime.run({
        requestId: `casual-${index}`,
        characterId: 'alpha',
        source: 'test',
        userMessage: `今天怎么样${index}`,
        messages: [],
        emotion: { current: 'calm' },
      });
      assert.ok(result.finalReply);
      assert.equal(result.metrics.roleIsolation, true);
      summary.casual++;
    }

    for (let index = 0; index < 20; index++) {
      const result = await runtime.run({
        requestId: `context-${index}`,
        characterId: 'alpha',
        source: 'test',
        userMessage: '那咋了',
        messages: [{ role: 'assistant', content: `刚才说到论文${index}` }],
        emotion: { current: 'calm' },
      });
      assert.equal(result.dialogueAct, 'followup');
      assert.ok(result.referents.previousAssistant.includes('论文'));
      summary.context++;
    }

    const acknowledgement = await runtime.run({
      requestId: 'ack-context',
      characterId: 'alpha',
      source: 'test',
      userMessage: '没错',
      messages: [
        { role: 'user', content: '像真的小瓜' },
        { role: 'assistant', content: '是瓜瓜呀' },
        { role: 'user', content: '就是你' },
        { role: 'assistant', content: '好好好 我就是我' },
      ],
      emotion: { current: 'happy' },
    });
    assert.equal(acknowledgement.dialogueAct, 'followup', '短确认句必须承接上一条助手消息');
    assert.equal(acknowledgement.referents.previousAssistant, '好好好 我就是我');
    assert.equal(acknowledgement.initialDraftReply, '哎呀 别老盯着我看啦');
    assert.equal(acknowledgement.finalReply, '那当然', '无依据新增“盯着看”场景时必须触发重写');
    assert.equal(acknowledgement.rewriteCount, 1);

    const fragmentAcknowledgement = await runtime.run({
      requestId: 'fragment-ack',
      characterId: 'alpha',
      source: 'test',
      userMessage: '学弟收到',
      messages: [
        { role: 'user', content: '好吧，这么小的负责' },
        { role: 'assistant', content: '那我再加份芒果糯米饭！' },
      ],
      emotion: { current: 'happy' },
    });
    assert.equal(fragmentAcknowledgement.dialogueAct, 'followup', '“收到”类回复要承接上一轮');
    assert.equal(fragmentAcknowledgement.initialDraftReply, '笑鼠 明');
    assert.equal(fragmentAcknowledgement.finalReply, '好滴', '截断到单个内容字的半句必须重写');
    assert.equal(fragmentAcknowledgement.rewriteCount, 1);

    const danglingFollowup = await runtime.run({
      requestId: 'dangling-followup',
      characterId: 'alpha',
      source: 'test',
      userMessage: '那你说说，咋对我好了',
      messages: [
        { role: 'user', content: '你就知道欺负我' },
        { role: 'assistant', content: '哪有 我对你可好了' },
      ],
      emotion: { current: 'happy' },
    });
    assert.equal(danglingFollowup.dialogueAct, 'followup', '“那你说说”必须承接上一条说法');
    assert.equal(danglingFollowup.initialDraftReply, '好好好 我坏我坏 你对');
    assert.equal(danglingFollowup.finalReply, '那我以后多哄你', '以“你对”等依存短语结尾的残句必须重写');
    assert.equal(danglingFollowup.rewriteCount, 1);

    const liveNicknameRequest = await runtime.run({
      requestId: 'live-nickname-request',
      characterId: 'alpha',
      source: 'test',
      userMessage: '以后叫我爸爸',
      messages: [],
      emotion: { current: 'calm' },
    });
    assert.equal(liveNicknameRequest.dialogueAct, 'request');
    assert.equal(liveNicknameRequest.retrievedMemories.length, 0, 'live nickname request must not retrieve nickname history');

    const ambiguousRecall = await runtime.run({
      requestId: 'ambiguous-recall',
      characterId: 'alpha',
      source: 'test',
      userMessage: '你还记得我上次说的那件事吗',
      messages: [],
      emotion: { current: 'calm' },
    });
    assert.equal(ambiguousRecall.memoryPlan.reason, 'ambiguous_recall');
    assert.equal(ambiguousRecall.retrievedMemories.length, 0, '含糊回忆不能擅自绑定某条真实记忆');
    assert.equal(ambiguousRecall.finalReply, '你说哪件呀');

    const punctuationOnly = await runtime.run({
      requestId: 'punctuation-only',
      characterId: 'alpha',
      source: 'test',
      userMessage: '在吗',
      messages: [],
      emotion: { current: 'calm' },
    });
    assert.equal(punctuationOnly.finalReply, '嗯？');
    assert.equal(punctuationOnly.validation.pass, true, punctuationOnly.validation.issues.join(','));

    const retryTwice = await runtime.run({
      requestId: 'retry-twice',
      characterId: 'alpha',
      source: 'test',
      userMessage: '在干嘛',
      messages: [],
      emotion: { current: 'calm' },
    });
    assert.equal(retryTwice.finalReply, '好了');
    assert.equal(retryTwice.rewriteCount, 2, '终审前允许两次结构性重写');
    assert.equal(retryTwice.metrics.blockedByQualityGate, false);

    for (let index = 0; index < 20; index++) {
      const slug = index % 2 === 0 ? 'alpha' : 'beta';
      const expectedFood = slug === 'alpha' ? '草莓蛋糕' : '芒果蛋糕';
      const forbiddenFood = slug === 'alpha' ? '芒果蛋糕' : '草莓蛋糕';
      const result = await runtime.run({
        requestId: `recall-${index}`,
        characterId: slug,
        source: 'test',
        userMessage: '你记得生日和小寿星吗',
        messages: [],
        emotion: { current: 'calm' },
      });
      assert.ok(result.finalReply.includes(expectedFood));
      assert.ok(!result.finalReply.includes(forbiddenFood));
      assert.equal(result.validation.roleIsolation, true);
      assert.equal(result.rewriteCount, 1);
      summary.recall++;
    }

    const repeatedHistory = [];
    for (let index = 0; index < 5; index++) {
      const result = await runtime.run({
        requestId: `repeat-${index}`,
        characterId: 'alpha',
        source: 'test',
        userMessage: '在吗',
        messages: repeatedHistory,
        emotion: { current: 'calm' },
      });
      const recentReplies = repeatedHistory.filter(message => message.role === 'assistant').map(message => message.content);
      const repeatSimilarity = maximumRecentSimilarity(result.finalReply, recentReplies);
      assert.ok(
        repeatSimilarity < 0.82 || recentReplies.length === 0,
        `repeat-${index} similarity=${repeatSimilarity} reply=${result.finalReply} recent=${recentReplies.join('/')}`,
      );
      repeatedHistory.push({ role: 'user', content: '在吗' }, { role: 'assistant', content: result.finalReply });
      summary.repeated++;
    }

    const stats = runtime.checkpointStats();
    assert.ok(stats.threads <= 25, `checkpoint threads should stay <=25, got ${stats.threads}`);
    assert.ok(modelCalls >= 75, 'main graph should call the model node');
    assert.ok(fs.existsSync(checkpointPath));

    const guabaoCards = fs.readFileSync(
      path.join(__dirname, '..', '.claude', 'skills', 'echo', 'echoes', 'guabao', 'knowledge', 'chats', 'distilled', 'memory-cards.json'),
      'utf-8',
    );
    assert.ok(!/fallback_repl(?:y|ies)|force_variant_reply/.test(guabaoCards), 'memory cards should not contain fixed reply fields');

    console.log(JSON.stringify({
      ok: true,
      summary,
      modelCalls,
      checkpointThreads: stats.threads,
      roleIsolation: true,
      structuredMemory: true,
      semanticDeduplication: true,
    }, null, 2));
  } finally {
    runtime?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
