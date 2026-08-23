const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCharacterMemoryRepository } = require('../server/repositories/character-memory-repository');
const { createReplyRuntime } = require('../server/graphs/reply-graph');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8');
}

function createCharacter(root) {
  const slug = 'guabao';
  writeJson(path.join(root, slug, 'meta.json'), { name: '瓜包', slug });
  writeJson(path.join(root, slug, 'knowledge', 'chats', 'distilled', 'memory-cards.json'), {
    cards: [
      {
        id: 'private_names',
        aliases: ['瓜瓜', '叫我'],
        summary: '历史称呼里出现过瓜瓜',
        requires_intent: true,
        retrieval_scope: 'historical_query',
        intent_patterns: ['瓜瓜', '叫我'],
        topics: ['nickname'],
      },
      {
        id: 'food_preferences',
        aliases: ['吃', '好吃'],
        summary: '喜欢吃好吃的',
        topics: ['food'],
      },
      {
        id: 'birthday',
        aliases: ['生日', '小寿星'],
        summary: '生日时被叫过小寿星',
        requires_intent: true,
        intent_patterns: ['生日', '小寿星'],
        required_groups: [['小寿星']],
        topics: ['relationship'],
      },
    ],
  });
  writeJson(path.join(root, slug, 'data', 'imported_history.json'), []);
}

async function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-v03-'));
  const checkpointPath = path.join(tempRoot, 'reply.sqlite');
  let runtime;

  try {
    createCharacter(tempRoot);
    const repository = createCharacterMemoryRepository({ rootDir: tempRoot });
    runtime = createReplyRuntime({
      repository,
      checkpointPath,
      generateReply: async state => (
        state.requestId === 'irrelevant-memory' ? '想吃什么呀' : '当然记得'
      ),
    });

    const food = await runtime.run({
      requestId: 'irrelevant-memory',
      characterId: 'guabao',
      source: 'test',
      userMessage: '想吃椰子',
      messages: [],
    });
    const foodEvidenceIds = food.retrievedMemories.map(item => item.sourceId);
    assert.deepEqual(
      foodEvidenceIds,
      ['food_preferences'],
      `普通饮食话题只能取得饮食相关记忆，实际证据：${foodEvidenceIds.join(',')}`,
    );

    const invalid = await runtime.run({
      requestId: 'invalid-after-rewrite',
      characterId: 'guabao',
      source: 'test',
      userMessage: '你记得生日和小寿星吗',
      messages: [],
    });
    assert.equal(invalid.rewriteCount, 2, '无事实草稿应在两次重写机会用尽后被拦截');
    assert.equal(invalid.validation.pass, false, '重写仍缺少必需事实时应保留失败状态');
    assert.equal(invalid.finalReply, '', '校验未通过的文本不能成为用户可见回复');
    assert.equal(invalid.metrics.blockedByQualityGate, true);

    console.log('v0.3 memory relevance and quality gate: PASS');
  } finally {
    runtime?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
