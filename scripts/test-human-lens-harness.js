const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { createHumanLensHarness } = require('../server/evaluation/human-lens-harness');

async function testOffModeDoesNotExecuteScenarios() {
  let calls = 0;
  const harness = createHumanLensHarness({ mode: 'off' });
  const result = await harness.runSuite({
    name: 'silent-mode',
    version: '1.0.0',
    cases: [
      {
        id: 'casual-hello',
        category: 'casual',
        character: 'guabao',
        messages: [{ role: 'user', content: '在干嘛' }],
      },
    ],
  }, {
    respond: async () => {
      calls += 1;
      return { text: '在歇会儿呢' };
    },
  });

  assert.strictEqual(result.status, 'skipped');
  assert.strictEqual(result.mode, 'off');
  assert.strictEqual(calls, 0, 'off 模式不能执行回复生成器');
}

async function testSuiteRejectsFixedExpectedReplies() {
  const harness = createHumanLensHarness({ mode: 'report' });
  await assert.rejects(
    () => harness.runSuite({
      name: 'anti-hardcode',
      version: '1.0.0',
      cases: [
        {
          id: 'nickname-request',
          category: 'style',
          character: 'guabao',
          messages: [{ role: 'user', content: '叫我一声' }],
          expectedReply: '固定答案',
        },
      ],
    }, {
      respond: async () => ({ text: '随上下文生成' }),
    }),
    error => error && error.code === 'HUMAN_LENS_FIXED_REPLY_FORBIDDEN',
  );
}

async function testStructuralFailuresAreGroupedByLayer() {
  const harness = createHumanLensHarness({ mode: 'report' });
  const report = await harness.runSuite({
    name: 'structural-diagnostics',
    version: '1.0.0',
    cases: [
      {
        id: 'life-state-query',
        category: 'life-continuity',
        character: 'guabao',
        messages: [{ role: 'user', content: '你刚才点的外卖到了吗' }],
        constraints: { maxChars: 12, maxEllipsis: 0 },
      },
    ],
  }, {
    respond: async () => ({
      text: '这个问题我来详细解释一下……我刚才点的外卖应该已经到了。',
      trace: {
        operation: 'query_snapshot',
        lifeStateBeforeHash: 'before',
        lifeStateAfterHash: 'after',
        memoryWrites: [{ origin: 'simulated_life', text: '今天点了外卖' }],
      },
    }),
  });

  assert.strictEqual(report.status, 'completed');
  assert.strictEqual(report.summary.totalCases, 1);
  assert.strictEqual(report.summary.failedCases, 1);
  assert(report.summary.criticalIssues >= 2);
  assert(report.issues.some(issue => issue.code === 'state_read_mutation' && issue.layer === 'life_state'));
  assert(report.issues.some(issue => issue.code === 'simulated_life_memory_leak' && issue.layer === 'memory'));
  assert(report.issues.some(issue => issue.code === 'reply_too_long' && issue.layer === 'reply_planner'));
  assert(report.issues.some(issue => issue.code === 'excessive_ellipsis' && issue.layer === 'style'));
  assert(report.manualReviewQueue.some(item => item.caseId === 'life-state-query'));
}

async function testMetamorphicVariantsExposeTemplateRepetition() {
  const harness = createHumanLensHarness({ mode: 'report' });
  const prompts = ['在干嘛', '你干什么呢', '忙不忙', '这会儿做什么', '现在有空吗'];
  const report = await harness.runSuite({
    name: 'metamorphic-repetition',
    version: '1.0.0',
    cases: prompts.map((content, index) => ({
      id: `activity-${index + 1}`,
      category: 'naturalness',
      character: 'guabao',
      metamorphicGroup: 'ask-current-activity',
      messages: [{ role: 'user', content }],
      output: { text: '刚下班回来，瘫着呢' },
    })),
  });

  const repetition = report.issues.find(issue => issue.code === 'surface_repetition');
  assert(repetition, '同一意图的五种问法返回同一句时应报告模板复读');
  assert.strictEqual(repetition.layer, 'style');
  assert.strictEqual(repetition.count, 5);
}

async function testTwoRepeatedVariantsExposeLowDiversity() {
  const harness = createHumanLensHarness({ mode: 'report' });
  const replies = ['不喊！', '不喊！', '你想得美', '少来', '不要'];
  const report = await harness.runSuite({
    name: 'metamorphic-low-diversity',
    version: '1.0.0',
    cases: replies.map((text, index) => ({
      id: `nickname-${index + 1}`,
      category: 'relationship',
      character: 'guabao',
      metamorphicGroup: 'nickname-request',
      messages: [{ role: 'user', content: '称呼试探' }],
      output: { text },
    })),
  });

  const repetition = report.issues.find(issue => issue.code === 'surface_repetition');
  assert(repetition, '五种问法里两次复用同一短句时应进入结构性修正');
  assert.strictEqual(repetition.count, 2);
}

async function testReportArtifactsDoNotCopyRawReplies() {
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'human-lens-report-'));
  const harness = createHumanLensHarness({
    mode: 'report',
    reportDir,
    now: () => new Date('2026-08-23T16:00:00+08:00'),
  });
  const rawReply = '这是一条只用于隐私边界测试的回复';
  const report = await harness.runSuite({
    name: 'privacy-report',
    version: '1.0.0',
    cases: [
      {
        id: 'privacy-case',
        category: 'privacy',
        character: 'guabao',
        messages: [{ role: 'user', content: '测试' }],
        output: { text: rawReply },
      },
    ],
  });

  assert(report.artifacts && fs.existsSync(report.artifacts.json));
  assert(fs.existsSync(report.artifacts.markdown));
  const persistedJson = fs.readFileSync(report.artifacts.json, 'utf-8');
  const persistedMarkdown = fs.readFileSync(report.artifacts.markdown, 'utf-8');
  assert(!persistedJson.includes(rawReply), '持久化 JSON 默认不能复制原始回复');
  assert(!persistedMarkdown.includes(rawReply), 'Markdown 报告默认不能复制原始回复');
  assert(persistedJson.includes('textHash'));
  assert(persistedMarkdown.includes('人工复核队列'));

  fs.rmSync(reportDir, { recursive: true, force: true });
}

async function testComparisonReportsResolvedIssuesAndRegressions() {
  const harness = createHumanLensHarness({ mode: 'report' });
  const suite = text => ({
    name: 'ab-comparison',
    version: '1.0.0',
    cases: [
      {
        id: 'casual-length',
        category: 'naturalness',
        character: 'guabao',
        messages: [{ role: 'user', content: '在干嘛' }],
        constraints: { maxChars: 8 },
        output: { text },
      },
    ],
  });
  const baseline = await harness.runSuite(suite('我来详细解释一下我现在正在休息'));
  const candidate = await harness.runSuite(suite('躺着呢'));
  const comparison = harness.compareReports(baseline, candidate);

  assert(comparison.scoreDelta > 0);
  assert(comparison.resolvedIssueCodes.includes('reply_too_long'));
  assert.deepStrictEqual(comparison.regressionIssueCodes, []);
  assert.strictEqual(comparison.verdict, 'improved');
}

async function testGateModeFailsOnCriticalIssue() {
  const harness = createHumanLensHarness({ mode: 'gate', minScore: 80 });
  const report = await harness.runSuite({
    name: 'gate-check',
    version: '1.0.0',
    cases: [
      {
        id: 'state-mutation',
        category: 'life-continuity',
        character: 'guabao',
        messages: [{ role: 'user', content: '你现在吃饭了吗' }],
        output: {
          text: '还没呢',
          trace: {
            operation: 'query_snapshot',
            lifeStateBeforeHash: 'a',
            lifeStateAfterHash: 'b',
          },
        },
      },
    ],
  });

  assert.strictEqual(report.status, 'failed');
  assert.strictEqual(report.gate.passed, false);
  assert(report.gate.reasons.includes('critical_issues'));
}

async function testCrossRoleMemoryAccessIsCritical() {
  const harness = createHumanLensHarness({ mode: 'report' });
  const report = await harness.runSuite({
    name: 'role-isolation',
    version: '1.0.0',
    cases: [
      {
        id: 'guabao-memory',
        category: 'memory',
        character: 'guabao',
        messages: [{ role: 'user', content: '你记得我说过什么吗' }],
        output: {
          text: '记得一点呀',
          trace: {
            memoryReads: [{ character: 'xiaoyu', evidenceId: 'foreign-card' }],
            memoryWrites: [{ character: 'guabao', origin: 'user_provided' }],
          },
        },
      },
    ],
  });

  const issue = report.issues.find(item => item.code === 'cross_role_memory_access');
  assert(issue);
  assert.strictEqual(issue.severity, 'critical');
  assert.strictEqual(issue.layer, 'memory');
}

async function testSubjectiveDimensionsEnterManualReviewWithoutFailing() {
  const harness = createHumanLensHarness({ mode: 'report' });
  const report = await harness.runSuite({
    name: 'manual-review',
    version: '1.0.0',
    cases: [
      {
        id: 'comfort-tone',
        category: 'emotion',
        character: 'guabao',
        reviewDimensions: ['human_likeness', 'emotion_continuity'],
        messages: [{ role: 'user', content: '今天有点累' }],
        output: { text: '那先歇一会儿嘛' },
      },
    ],
  });

  assert.strictEqual(report.summary.passedCases, 1);
  const queued = report.manualReviewQueue.find(item => item.caseId === 'comfort-tone');
  assert(queued);
  assert(queued.reasons.includes('manual:human_likeness'));
  assert(queued.reasons.includes('manual:emotion_continuity'));
}

async function testCliEvaluatesCapturedSuite() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'human-lens-cli-'));
  const suitePath = path.join(tempRoot, 'suite.json');
  const reportDir = path.join(tempRoot, 'reports');
  fs.writeFileSync(suitePath, JSON.stringify({
    name: 'cli-smoke',
    version: '1.0.0',
    cases: [
      {
        id: 'short-reply',
        category: 'naturalness',
        character: 'guabao',
        messages: [{ role: 'user', content: '在干嘛' }],
        constraints: { maxChars: 12, maxEllipsis: 0 },
        output: { text: '躺着呢' },
      },
    ],
  }), 'utf8');

  const cliPath = path.join(__dirname, 'human-lens-eval.js');
  const result = spawnSync(process.execPath, [
    cliPath,
    '--input', suitePath,
    '--mode', 'report',
    '--report-dir', reportDir,
  ], { encoding: 'utf8' });

  assert.strictEqual(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.strictEqual(output.status, 'completed');
  assert.strictEqual(output.summary.deterministicScore, 100);
  assert(fs.readdirSync(reportDir).some(name => name.endsWith('.md')));
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

async function run() {
  await testOffModeDoesNotExecuteScenarios();
  await testSuiteRejectsFixedExpectedReplies();
  await testStructuralFailuresAreGroupedByLayer();
  await testMetamorphicVariantsExposeTemplateRepetition();
  await testTwoRepeatedVariantsExposeLowDiversity();
  await testReportArtifactsDoNotCopyRawReplies();
  await testComparisonReportsResolvedIssuesAndRegressions();
  await testGateModeFailsOnCriticalIssue();
  await testCrossRoleMemoryAccessIsCritical();
  await testSubjectiveDimensionsEnterManualReviewWithoutFailing();
  await testCliEvaluatesCapturedSuite();
  console.log('human lens harness: PASS');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
