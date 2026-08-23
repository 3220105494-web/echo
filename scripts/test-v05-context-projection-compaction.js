const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { createCharacterMemoryRepository } = require('../server/repositories/character-memory-repository');
const { createReplyRuntime } = require('../server/graphs/reply-graph');
const { createAiriCoreAgentRuntime } = require('../server/runtime/airi-core');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8');
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-v05-'));
  let replyRuntime;

  try {
    const slug = 'guabao';
    const cardsFile = path.join(tempRoot, slug, 'knowledge', 'chats', 'distilled', 'memory-cards.json');
    writeJson(path.join(tempRoot, slug, 'meta.json'), { name: '瓜包', slug });
    writeJson(cardsFile, { cards: [{ id: 'food_preferences', summary: '喜欢火锅和寿喜烧' }] });
    writeJson(path.join(tempRoot, slug, 'data', 'imported_history.json'), []);
    const cardsHashBefore = sha256(cardsFile);
    const repository = createCharacterMemoryRepository({ rootDir: tempRoot });
    let generatedState;

    replyRuntime = createReplyRuntime({
      repository,
      checkpointPath: path.join(tempRoot, 'reply.sqlite'),
      generateReply: async state => {
        generatedState = state;
        return '刚忙完呀';
      },
    });

    const runtime = createAiriCoreAgentRuntime({
      replyRuntime,
      deliveryMode: 'shadow',
      recentTurnLimit: 2,
      summarizeCompactedHistory: ({ removedTurnCount }) => `较早的${removedTurnCount}轮对话仍保存在完整记录中`,
    });
    const oldMessages = [
      ['user', '旧问题一'], ['assistant', '旧回答一'],
      ['user', '旧问题二'], ['assistant', '旧回答二'],
      ['user', '最近问题一'], ['assistant', '最近回答一'],
      ['user', '最近问题二'], ['assistant', '最近回答二'],
    ];
    for (const [role, content] of oldMessages) {
      runtime.session.appendSessionMessage('main', { role, content });
    }
    runtime.context.ingest({ strategy: 'replace-self', source: 'life', text: '今晚直播' });

    const result = await runtime.ingest({
      sessionId: 'main',
      characterId: slug,
      userMessage: '现在忙完了吗',
      source: 'test',
      memoryEvidence: [{ sourceId: 'food_preferences', summary: '喜欢火锅和寿喜烧' }],
      emotion: { current: 'tired' },
    });

    assert.equal(runtime.session.getSessionMessages('main').length, 10, '完整会话记录必须保留');
    assert.equal(result.providerMessages.filter(message => message.role !== 'system').length, 5);
    assert.ok(result.providerMessages.some(message => message.content.includes('较早的2轮对话')));
    assert.ok(result.providerMessages.some(message => message.content.includes('证据ID：food_preferences')));
    assert.ok(result.providerMessages.some(message => message.content.includes('当前情绪：tired')));
    assert.ok(result.providerMessages.some(message => message.content.includes('今晚直播')));
    assert.ok(
      generatedState.contextMessages.some(message => message.content.includes('证据ID：food_preferences')),
      '投影后的证据上下文必须进入 Reply Graph 的模型边界',
    );
    assert.equal(sha256(cardsFile), cardsHashBefore, '上下文压缩不能修改完整记忆文件');

    console.log('v0.5 context projection and compaction: PASS');
  } finally {
    replyRuntime?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
