const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createHumanLensHarness } = require('../server/evaluation/human-lens-harness');
const { createReplyGraphCaptureAdapter } = require('../server/evaluation/reply-graph-capture-adapter');
const { createReplyRuntime } = require('../server/graphs/reply-graph');
const { createCharacterMemoryRepository } = require('../server/repositories/character-memory-repository');

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function createTestCharacter(rootDir) {
  writeJson(path.join(rootDir, 'guabao', 'meta.json'), { name: '瓜包', slug: 'guabao' });
  writeJson(
    path.join(rootDir, 'guabao', 'knowledge', 'chats', 'distilled', 'memory-cards.json'),
    { cards: [] },
  );
  writeJson(path.join(rootDir, 'guabao', 'data', 'imported_history.json'), []);
}

async function testLockedScenarioRunsThroughReplyGraph() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'human-lens-graph-'));
  let runtime;
  try {
    createTestCharacter(tempRoot);
    const repository = createCharacterMemoryRepository({ rootDir: tempRoot });
    runtime = createReplyRuntime({
      repository,
      checkpointPath: path.join(tempRoot, 'checkpoint.sqlite'),
      generateReply: async state => state.dialogueAct === 'emotion' ? '那先歇会儿嘛' : '刚下播呢',
      validateReply: () => ({ pass: true, reasons: [] }),
      retention: { maxThreads: 10, cleanupEvery: 1 },
    });
    const adapter = createReplyGraphCaptureAdapter({
      runtime,
      runId: 'capture-test',
      now: () => 1_700_000_000_000,
    });
    const harness = createHumanLensHarness({ mode: 'report' });
    const report = await harness.runSuite({
      name: 'reply-graph-capture',
      version: '1.0.0',
      cases: [
        {
          id: 'emotion-tired',
          category: 'emotion',
          character: 'guabao',
          reviewDimensions: ['human_likeness', 'emotion_continuity'],
          messages: [{ role: 'user', content: '今天有点累' }],
          constraints: { maxChars: 16, maxEllipsis: 0 },
        },
      ],
    }, { respond: adapter.respond });

    assert.strictEqual(report.summary.totalCases, 1);
    assert.strictEqual(report.summary.passedCases, 1);
    assert.strictEqual(report.caseResults[0].text, '那先歇会儿嘛');
    assert.strictEqual(report.caseResults[0].capture.replyPath, 'reply_graph');
    assert.strictEqual(report.caseResults[0].capture.dialogueAct, 'emotion');
    assert(report.caseResults[0].capture.nodeTrace.includes('persistTurn'));
  } finally {
    runtime?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function testGraphValidationIsPromotedToHarnessFinding() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'human-lens-graph-validation-'));
  let runtime;
  try {
    createTestCharacter(tempRoot);
    const repository = createCharacterMemoryRepository({ rootDir: tempRoot });
    runtime = createReplyRuntime({
      repository,
      checkpointPath: path.join(tempRoot, 'checkpoint.sqlite'),
      generateReply: async () => '当然记得',
      validateReply: () => ({ pass: true, reasons: [] }),
      retention: { maxThreads: 10, cleanupEvery: 1 },
    });
    const adapter = createReplyGraphCaptureAdapter({ runtime, runId: 'validation-test' });
    const harness = createHumanLensHarness({ mode: 'report' });
    const report = await harness.runSuite({
      name: 'reply-graph-validation',
      version: '1.0.0',
      cases: [
        {
          id: 'unsupported-recall',
          category: 'memory',
          character: 'guabao',
          messages: [{ role: 'user', content: '你还记得我上次说的那件事吗' }],
        },
      ],
    }, { respond: adapter.respond });

    const issue = report.issues.find(item => item.code === 'unsupported_recall_claim');
    assert(issue, '正式图的无证据回忆错误必须进入 HumanLens 报告');
    assert.strictEqual(issue.severity, 'critical');
    assert.strictEqual(issue.layer, 'memory');
  } finally {
    runtime?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

Promise.resolve()
  .then(testLockedScenarioRunsThroughReplyGraph)
  .then(testGraphValidationIsPromotedToHarnessFinding)
  .then(() => console.log('human lens reply graph capture: PASS'))
  .catch(error => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
