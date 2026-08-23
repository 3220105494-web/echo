const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCharacterMemoryRepository } = require('../server/repositories/character-memory-repository');
const { createShadowReplyRuntime } = require('../server/graphs/shadow-reply-graph');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8');
}

function createCharacter(root, slug, fact) {
  writeJson(path.join(root, slug, 'meta.json'), { name: slug, slug });
  writeJson(path.join(root, slug, 'knowledge', 'chats', 'distilled', 'memory-cards.json'), {
    cards: [{ id: `${slug}-birthday`, aliases: ['生日', '礼物'], summary: fact }],
  });
  writeJson(path.join(root, slug, 'data', 'imported_history.json'), [
    { role: 'user', content: `以前聊过生日，${fact}`, timestamp: 1000 },
    { role: 'assistant', content: '嗯嗯我记着', timestamp: 1100 },
  ]);
}

async function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-shadow-'));
  const checkpointPath = path.join(tempRoot, 'checkpoints', 'shadow.sqlite');
  let runtime = null;
  try {
    createCharacter(tempRoot, 'alpha', 'alpha喜欢草莓蛋糕');
    createCharacter(tempRoot, 'beta', 'beta喜欢芒果蛋糕');
    const repository = createCharacterMemoryRepository({ rootDir: tempRoot });
    runtime = createShadowReplyRuntime({
      repository,
      checkpointPath,
      normalizeReply: value => String(value || '').replace(/[。.]$/u, '').trim(),
      validateReply: state => ({
        pass: [...state.draftReply].length <= 16,
        reasons: [...state.draftReply].length > 16 ? ['reply_too_long'] : [],
      }),
      rewriteReply: state => state.legacyReply || state.draftReply.slice(0, 12),
    });

    const cases = [
      { id: 'recall-alpha', slug: 'alpha', user: '你记得我生日喜欢什么吗', raw: '我当然记得你喜欢草莓蛋糕呀', legacy: '草莓蛋糕呀', expectedAct: 'recall' },
      { id: 'recall-beta', slug: 'beta', user: '以前生日聊过什么', raw: '我记得是芒果蛋糕', legacy: '芒果蛋糕', expectedAct: 'recall' },
      { id: 'nickname', slug: 'alpha', user: '以后叫我爸爸', raw: '我觉得这个称呼可能有点奇怪所以还是不要这样称呼比较好', legacy: '不叫', expectedAct: 'request' },
      { id: 'emotion', slug: 'alpha', user: '呜呜', raw: '怎么啦', legacy: '怎么啦', expectedAct: 'emotion' },
      { id: 'followup', slug: 'alpha', user: '那咋了', raw: '就刚说的呀', legacy: '就刚说的呀', expectedAct: 'followup' },
      { id: 'food', slug: 'alpha', user: '想吃火锅', raw: '那就去吃呀', legacy: '那就去吃呀', expectedAct: 'casual' },
      { id: 'work', slug: 'alpha', user: '论文写不动了', raw: '先歇一会儿', legacy: '先歇会', expectedAct: 'casual' },
      { id: 'care', slug: 'alpha', user: '我胃有点不舒服', raw: '先喝点温水好不好', legacy: '先喝点温水', expectedAct: 'emotion' },
      { id: 'casual', slug: 'alpha', user: '在吗', raw: '在呀', legacy: '在呀', expectedAct: 'casual' },
      { id: 'repeat', slug: 'alpha', user: '你呢', raw: '在呀', legacy: '嗯嗯', expectedAct: 'casual', history: [{ role: 'assistant', content: '在呀' }] },
    ];

    const results = [];
    for (const item of cases) {
      const threadId = `shadow:${item.slug}:${item.id}`;
      const result = await runtime.run({
        requestId: item.id,
        threadId,
        characterId: item.slug,
        source: 'test',
        messages: item.history || [{ role: 'assistant', content: '刚才还在聊呢' }],
        userMessage: item.user,
        emotion: { current: 'calm', intensity: 0.5 },
        rawReply: item.raw,
        legacyReply: item.legacy,
        startedAt: Date.now(),
      });
      assert.equal(result.dialogueAct, item.expectedAct, `${item.id} dialogue act`);
      assert.equal(result.validation.roleIsolation, true, `${item.id} role isolation`);
      assert.ok(result.finalReply, `${item.id} final reply`);
      assert.ok(result.nodeTrace.includes('persistTurn'), `${item.id} persist node`);
      assert.ok(result.metrics.contextRelevance >= 0 && result.metrics.contextRelevance <= 1, `${item.id} relevance range`);
      assert.ok(result.metrics.novelty >= 0 && result.metrics.novelty <= 1, `${item.id} novelty range`);
      assert.ok(result.retrievedMemories.every(memory => memory.characterId === item.slug), `${item.id} evidence isolation`);

      const snapshot = await runtime.getState(threadId);
      assert.equal(snapshot.values.requestId, item.id, `${item.id} checkpoint request`);
      assert.equal(snapshot.values.finalReply, result.finalReply, `${item.id} checkpoint reply`);
      results.push({
        id: item.id,
        act: result.dialogueAct,
        evidence: result.retrievedMemories.length,
        rewriteCount: result.rewriteCount,
        relevance: result.metrics.contextRelevance,
        novelty: result.metrics.novelty,
      });
    }

    const alphaRecall = results.find(item => item.id === 'recall-alpha');
    const betaRecall = results.find(item => item.id === 'recall-beta');
    assert.ok(alphaRecall.evidence > 0, 'alpha recall should retrieve evidence');
    assert.ok(betaRecall.evidence > 0, 'beta recall should retrieve evidence');
    assert.equal(results.find(item => item.id === 'nickname').rewriteCount, 1, 'long nickname reply should use rewrite edge');
    assert.ok(fs.existsSync(checkpointPath), 'SQLite checkpoint file should exist');

    console.log(JSON.stringify({
      ok: true,
      runtime: { node: process.versions.node, modules: process.versions.modules },
      cases: results.length,
      checkpoint: true,
      roleIsolation: true,
      conditionalRewrite: true,
      results,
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
