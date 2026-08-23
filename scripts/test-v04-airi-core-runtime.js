const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCharacterMemoryRepository } = require('../server/repositories/character-memory-repository');
const { createReplyRuntime } = require('../server/graphs/reply-graph');
const { createAiriCoreAgentRuntime } = require('../server/runtime/airi-core');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8');
}

function createCharacter(root, slug) {
  writeJson(path.join(root, slug, 'meta.json'), { name: slug, slug });
  writeJson(path.join(root, slug, 'knowledge', 'chats', 'distilled', 'memory-cards.json'), { cards: [] });
  writeJson(path.join(root, slug, 'data', 'imported_history.json'), []);
}

async function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-v04-'));
  let replyRuntime;

  try {
    createCharacter(tempRoot, 'alpha');
    createCharacter(tempRoot, 'beta');
    const repository = createCharacterMemoryRepository({ rootDir: tempRoot });
    replyRuntime = createReplyRuntime({
      repository,
      checkpointPath: path.join(tempRoot, 'reply.sqlite'),
      generateReply: async state => `收到${state.characterId}:${state.userMessage}`,
    });

    const runtime = createAiriCoreAgentRuntime({ replyRuntime, deliveryMode: 'shadow' });
    runtime.context.ingest({
      strategy: 'replace-self',
      source: 'life',
      text: '今晚八点直播',
    });
    runtime.context.ingest({
      strategy: 'append-self',
      source: 'life',
      text: '刚剪完视频',
    });

    const alpha = await runtime.ingest({
      sessionId: 'session-alpha',
      characterId: 'alpha',
      userMessage: '在干嘛',
      source: 'test',
    });
    const beta = await runtime.ingest({
      sessionId: 'session-beta',
      characterId: 'beta',
      userMessage: '吃了吗',
      source: 'test',
    });

    assert.equal(alpha.deliveryMode, 'shadow');
    assert.equal(alpha.reply.finalReply, '收到alpha:在干嘛');
    assert.equal(beta.reply.finalReply, '收到beta:吃了吗');
    assert.deepEqual(
      runtime.session.getSessionMessages('session-alpha').map(message => message.content),
      ['在干嘛', '收到alpha:在干嘛'],
    );
    assert.deepEqual(
      runtime.session.getSessionMessages('session-beta').map(message => message.content),
      ['吃了吗', '收到beta:吃了吗'],
    );
    assert.equal(alpha.contextSnapshot.life.length, 2);
    assert.ok(
      alpha.providerMessages.some(message => message.role === 'system' && message.content.includes('今晚八点直播')),
      'AIRI 消息投影应把活动上下文变为独立的 provider 消息',
    );
    const snapshot = runtime.context.snapshot();
    snapshot.life[0].text = '被外部修改';
    assert.equal(runtime.context.snapshot().life[0].text, '今晚八点直播', '上下文快照必须隔离内部状态');
    assert.equal(runtime.stream.snapshot().content, '收到beta:吃了吗');

    const previousGeneration = runtime.session.getSessionGeneration('session-alpha');
    runtime.resetSession('session-alpha');
    assert.equal(runtime.session.getSessionMessages('session-alpha').length, 0);
    assert.equal(runtime.session.getSessionGeneration('session-alpha'), previousGeneration + 1);

    console.log('v0.4 AIRI core runtime: PASS');
  } finally {
    replyRuntime?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
