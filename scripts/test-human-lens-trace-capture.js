const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createChatTraceCaptureAdapter } = require('../server/evaluation/chat-trace-capture-adapter');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'human-lens-trace-'));
try {
  const traceFile = path.join(tempRoot, 'trace.jsonl');
  const records = [
    {
      at: '2026-08-23T10:00:00.000Z',
      requestId: 'req-1',
      slug: 'guabao',
      stage: 'raw_llm',
      user: '在干嘛',
      reply: '原始模型稿',
    },
    {
      at: '2026-08-23T10:00:01.000Z',
      requestId: 'req-1',
      slug: 'guabao',
      stage: 'reply_graph',
      dialogueAct: 'casual',
      topic: 'casual',
      finalReply: '图内结果',
      validation: { pass: true, issues: [], roleIsolation: true },
      metrics: { novelty: 0.9 },
      evidence: [],
      nodeTrace: ['analyzeInput', 'persistTurn'],
    },
    {
      at: '2026-08-23T10:00:02.000Z',
      requestId: 'req-1',
      slug: 'guabao',
      stage: 'final',
      user: '在干嘛',
      reply: '用户收到的结果',
      replyPath: 'reply_graph',
    },
    {
      at: '2026-08-23T10:01:00.000Z',
      requestId: 'req-2',
      slug: 'xiaoyu',
      stage: 'final',
      user: '在吗',
      reply: '其他角色回复',
      replyPath: 'reply_graph',
    },
  ];
  fs.writeFileSync(traceFile, `${records.map(item => JSON.stringify(item)).join('\n')}\n`, 'utf8');

  const adapter = createChatTraceCaptureAdapter({ traceFile });
  const suite = adapter.buildSuite({ slug: 'guabao', limit: 40 });
  const emptySuite = adapter.buildSuite({ slug: 'guabao', limit: 0 });

  assert.strictEqual(suite.cases.length, 1);
  assert.strictEqual(suite.cases[0].messages[0].content, '在干嘛');
  assert.strictEqual(suite.cases[0].output.text, '用户收到的结果');
  assert.strictEqual(suite.cases[0].output.capture.dialogueAct, 'casual');
  assert.deepStrictEqual(suite.cases[0].output.capture.nodeTrace, ['analyzeInput', 'persistTurn']);
  assert(!JSON.stringify(suite).includes('原始模型稿'));
  assert(!JSON.stringify(suite).includes('其他角色回复'));
  assert.strictEqual(emptySuite.cases.length, 0);

  console.log('human lens trace capture: PASS');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
