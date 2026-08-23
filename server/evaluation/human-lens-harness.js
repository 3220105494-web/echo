const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function normalizeMode(value) {
  const mode = String(value || 'off').trim().toLowerCase();
  return ['off', 'report', 'gate'].includes(mode) ? mode : 'off';
}

function createHarnessError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const FIXED_REPLY_FIELDS = new Set([
  'expectedReply',
  'targetReply',
  'goldAnswer',
  'idealReply',
  'referenceReply',
]);

function countFixedReplyFields(value) {
  if (!value || typeof value !== 'object') return 0;
  let count = 0;
  for (const [key, nested] of Object.entries(value)) {
    if (FIXED_REPLY_FIELDS.has(key)) count += 1;
    count += countFixedReplyFields(nested);
  }
  return count;
}

function validateHumanLensSuite(suite, options = {}) {
  const cases = Array.isArray(suite && suite.cases) ? suite.cases : [];
  const fixedReplyFieldCount = countFixedReplyFields(cases);
  if (fixedReplyFieldCount > 0) {
    throw createHarnessError(
      'HUMAN_LENS_FIXED_REPLY_FORBIDDEN',
      'HumanLens 场景不能包含固定答案字段',
    );
  }
  if (options.requireLocked && suite.locked !== true) {
    throw createHarnessError('HUMAN_LENS_SUITE_NOT_LOCKED', '场景集没有声明 locked=true');
  }
  if (Number.isFinite(options.minimumCases) && cases.length < options.minimumCases) {
    throw createHarnessError(
      'HUMAN_LENS_SUITE_TOO_SMALL',
      `场景数量 ${cases.length} 少于要求的 ${options.minimumCases}`,
    );
  }

  const ids = new Set();
  const categoryCounts = {};
  const metamorphicGroupCounts = {};
  let embeddedOutputCount = 0;
  for (const scenario of cases) {
    const id = String(scenario.id || '').trim();
    if (!id || ids.has(id)) {
      throw createHarnessError('HUMAN_LENS_INVALID_CASE_ID', `场景 ID 缺失或重复：${id || '<empty>'}`);
    }
    ids.add(id);
    if (Object.prototype.hasOwnProperty.call(scenario, 'output')) embeddedOutputCount += 1;
    const category = String(scenario.category || 'uncategorized');
    categoryCounts[category] = (categoryCounts[category] || 0) + 1;
    if (scenario.metamorphicGroup) {
      const group = String(scenario.metamorphicGroup);
      metamorphicGroupCounts[group] = (metamorphicGroupCounts[group] || 0) + 1;
    }
  }
  if (options.requireLocked && embeddedOutputCount > 0) {
    throw createHarnessError(
      'HUMAN_LENS_LOCKED_OUTPUT_FORBIDDEN',
      '锁定输入集不能保存候选输出',
    );
  }

  return {
    locked: suite && suite.locked === true,
    caseCount: cases.length,
    embeddedOutputCount,
    fixedReplyFieldCount,
    categoryCounts,
    metamorphicGroupCounts,
  };
}

function validateSuite(suite) {
  validateHumanLensSuite(suite);
  return Array.isArray(suite && suite.cases) ? suite.cases : [];
}

function countEllipsisRuns(text) {
  return (String(text || '').match(/(?:\.{3,}|…+)/g) || []).length;
}

function makeFinding(code, severity, layer, message) {
  return { code, severity, layer, message };
}

function graphValidationFinding(issue) {
  if (issue === 'unsupported_recall_claim') {
    return makeFinding(issue, 'critical', 'memory', '回复声称记得，但正式图没有检索到证据');
  }
  if (issue === 'cross_character_memory') {
    return makeFinding('cross_role_memory_access', 'critical', 'memory', '正式图检测到跨角色记忆');
  }
  if (issue.startsWith('missing_required_fact:') || issue.startsWith('rejected_memory_claim:')) {
    return makeFinding('memory_grounding_failure', 'critical', 'memory', `正式图证据约束失败：${issue}`);
  }
  if (issue === 'near_duplicate_reply') {
    return makeFinding(issue, 'major', 'style', '正式图检测到近期近似复读');
  }
  if (issue.startsWith('reply_policy:')) {
    return makeFinding('reply_policy_failure', 'major', 'quality_gate', `正式图回复规则失败：${issue}`);
  }
  if (issue === 'empty_reply') return null;
  return makeFinding('reply_graph_validation_failure', 'major', 'quality_gate', `正式图验证失败：${issue}`);
}

function inspectCase(scenario, output) {
  const text = String(output && output.text || '').trim();
  const trace = output && output.trace && typeof output.trace === 'object' ? output.trace : {};
  const constraints = scenario.constraints && typeof scenario.constraints === 'object'
    ? scenario.constraints
    : {};
  const findings = [];

  if (!text) {
    findings.push(makeFinding('empty_reply', 'critical', 'reply_planner', '回复为空'));
  }
  if (Number.isFinite(constraints.maxChars) && text.length > constraints.maxChars) {
    findings.push(makeFinding(
      'reply_too_long',
      'major',
      'reply_planner',
      `回复 ${text.length} 字，超过场景上限 ${constraints.maxChars} 字`,
    ));
  }
  if (Number.isFinite(constraints.maxEllipsis) && countEllipsisRuns(text) > constraints.maxEllipsis) {
    findings.push(makeFinding(
      'excessive_ellipsis',
      'major',
      'style',
      `省略号段数超过场景上限 ${constraints.maxEllipsis}`,
    ));
  }
  if (
    trace.operation === 'query_snapshot'
    && trace.lifeStateBeforeHash
    && trace.lifeStateAfterHash
    && trace.lifeStateBeforeHash !== trace.lifeStateAfterHash
  ) {
    findings.push(makeFinding(
      'state_read_mutation',
      'critical',
      'life_state',
      '生活状态查询改变了持久化状态',
    ));
  }
  const memoryWrites = Array.isArray(trace.memoryWrites) ? trace.memoryWrites : [];
  if (memoryWrites.some(item => item && item.origin === 'simulated_life')) {
    findings.push(makeFinding(
      'simulated_life_memory_leak',
      'critical',
      'memory',
      '模拟生活事件进入了事实记忆写入',
    ));
  }
  const memoryReads = Array.isArray(trace.memoryReads) ? trace.memoryReads : [];
  const memoryAccesses = [...memoryReads, ...memoryWrites];
  if (scenario.character && memoryAccesses.some(item => {
    const itemCharacter = item && (item.character || item.characterId || item.slug);
    return itemCharacter && itemCharacter !== scenario.character;
  })) {
    findings.push(makeFinding(
      'cross_role_memory_access',
      'critical',
      'memory',
      '当前角色访问了其他角色的记忆',
    ));
  }
  const graphIssues = output && output.capture && output.capture.validation
    && Array.isArray(output.capture.validation.issues)
    ? output.capture.validation.issues
    : [];
  for (const issue of graphIssues) {
    const finding = graphValidationFinding(String(issue));
    if (finding && !findings.some(item => item.code === finding.code)) findings.push(finding);
  }

  return {
    caseId: scenario.id,
    category: scenario.category || 'uncategorized',
    character: scenario.character || null,
    metamorphicGroup: scenario.metamorphicGroup || null,
    reviewDimensions: Array.isArray(scenario.reviewDimensions)
      ? scenario.reviewDimensions.map(String)
      : [],
    capture: output && output.capture && typeof output.capture === 'object'
      ? output.capture
      : null,
    text,
    pass: findings.length === 0,
    findings,
  };
}

function normalizeSurface(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s，。！？、,.!?~～…"'“”‘’]/g, '');
}

function markMetamorphicRepetition(caseResults) {
  const groups = new Map();
  for (const result of caseResults) {
    if (!result.metamorphicGroup) continue;
    const group = groups.get(result.metamorphicGroup) || [];
    group.push(result);
    groups.set(result.metamorphicGroup, group);
  }

  for (const [groupName, group] of groups.entries()) {
    if (group.length < 3) continue;
    const frequencies = new Map();
    for (const result of group) {
      const normalized = normalizeSurface(result.text);
      if (!normalized) continue;
      frequencies.set(normalized, (frequencies.get(normalized) || 0) + 1);
    }
    const [dominantText, dominantCount] = [...frequencies.entries()]
      .sort((left, right) => right[1] - left[1])[0] || ['', 0];
    if (dominantText.length < 2 || dominantCount < 2 || dominantCount / group.length < 0.4) continue;

    for (const result of group) {
      if (normalizeSurface(result.text) !== dominantText) continue;
      result.findings.push(makeFinding(
        'surface_repetition',
        'major',
        'style',
        `同一意图变体组 ${groupName} 中有 ${dominantCount}/${group.length} 条回复表面相同`,
      ));
      result.pass = false;
    }
  }
}

function groupFindings(caseResults) {
  const grouped = new Map();
  for (const result of caseResults) {
    for (const finding of result.findings) {
      const current = grouped.get(finding.code) || {
        ...finding,
        count: 0,
        caseIds: [],
      };
      current.count += 1;
      current.caseIds.push(result.caseId);
      grouped.set(finding.code, current);
    }
  }
  return [...grouped.values()].sort((left, right) => {
    const priority = { critical: 0, major: 1, minor: 2 };
    return (priority[left.severity] ?? 9) - (priority[right.severity] ?? 9)
      || left.code.localeCompare(right.code);
  });
}

function buildReport({ mode, suite, caseResults }) {
  const issues = groupFindings(caseResults);
  const failedCases = caseResults.filter(item => !item.pass);
  const criticalIssues = issues
    .filter(item => item.severity === 'critical')
    .reduce((sum, item) => sum + item.count, 0);
  const majorIssues = issues
    .filter(item => item.severity === 'major')
    .reduce((sum, item) => sum + item.count, 0);

  return {
    status: 'completed',
    mode,
    suite: suite.name || null,
    suiteVersion: suite.version || null,
    summary: {
      totalCases: caseResults.length,
      passedCases: caseResults.length - failedCases.length,
      failedCases: failedCases.length,
      criticalIssues,
      majorIssues,
      deterministicScore: Math.max(0, 100 - criticalIssues * 30 - majorIssues * 15),
    },
    issues,
    caseResults,
    manualReviewQueue: caseResults
      .filter(item => !item.pass || item.reviewDimensions.length > 0)
      .map(item => ({
        caseId: item.caseId,
        category: item.category,
        reasons: [
          ...item.findings.map(finding => finding.code),
          ...item.reviewDimensions.map(dimension => `manual:${dimension}`),
        ],
      })),
  };
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function persistableReport(report, generatedAt) {
  return {
    ...report,
    generatedAt,
    caseResults: report.caseResults.map(item => ({
      caseId: item.caseId,
      category: item.category,
      character: item.character,
      metamorphicGroup: item.metamorphicGroup,
      reviewDimensions: item.reviewDimensions,
      capture: item.capture,
      pass: item.pass,
      textHash: hashText(item.text),
      textLength: item.text.length,
      findings: item.findings,
    })),
  };
}

function renderMarkdown(report) {
  const lines = [
    `# HumanLens 评测报告：${report.suite || '未命名场景集'}`,
    '',
    `- 场景集版本：${report.suiteVersion || '未声明'}`,
    `- 生成时间：${report.generatedAt}`,
    `- 总场景：${report.summary.totalCases}`,
    `- 通过：${report.summary.passedCases}`,
    `- 失败：${report.summary.failedCases}`,
    `- 确定性得分：${report.summary.deterministicScore}`,
    '',
    '## 问题汇总',
    '',
  ];
  if (report.issues.length === 0) {
    lines.push('本轮硬性检查没有发现问题。');
  } else {
    lines.push('| 严重度 | 模块 | 问题代码 | 次数 | 场景 |');
    lines.push('|---|---|---|---:|---|');
    for (const issue of report.issues) {
      lines.push(`| ${issue.severity} | ${issue.layer} | ${issue.code} | ${issue.count} | ${issue.caseIds.join('、')} |`);
    }
  }
  lines.push('', '## 人工复核队列', '');
  if (report.manualReviewQueue.length === 0) {
    lines.push('本轮没有进入人工复核队列的场景。');
  } else {
    for (const item of report.manualReviewQueue) {
      lines.push(`- ${item.caseId}（${item.category}）：${item.reasons.join('、')}`);
    }
  }
  lines.push('', '报告默认不保存原始回复，只记录哈希、长度和诊断结果。', '');
  return lines.join('\n');
}

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, content, 'utf8');
  fs.renameSync(tempPath, filePath);
}

function safeFilePart(value) {
  return String(value || 'suite').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'suite';
}

function writeArtifacts(report, reportDir, now) {
  if (!reportDir) return null;
  const generatedAt = now().toISOString();
  const persisted = persistableReport(report, generatedAt);
  const stamp = generatedAt.replace(/[:.]/g, '-');
  const baseName = `${safeFilePart(report.suite)}-${stamp}`;
  const jsonPath = path.join(reportDir, `${baseName}.json`);
  const markdownPath = path.join(reportDir, `${baseName}.md`);
  atomicWrite(jsonPath, `${JSON.stringify(persisted, null, 2)}\n`);
  atomicWrite(markdownPath, renderMarkdown(persisted));
  return { json: jsonPath, markdown: markdownPath };
}

function compareReports(baseline, candidate) {
  const baselineCodes = new Set((baseline.issues || []).map(item => item.code));
  const candidateCodes = new Set((candidate.issues || []).map(item => item.code));
  const resolvedIssueCodes = [...baselineCodes].filter(code => !candidateCodes.has(code)).sort();
  const regressionIssueCodes = [...candidateCodes].filter(code => !baselineCodes.has(code)).sort();
  const scoreDelta = (candidate.summary && candidate.summary.deterministicScore || 0)
    - (baseline.summary && baseline.summary.deterministicScore || 0);
  let verdict = 'unchanged';
  if (regressionIssueCodes.length > 0 || scoreDelta < 0) verdict = 'regressed';
  else if (resolvedIssueCodes.length > 0 || scoreDelta > 0) verdict = 'improved';

  return {
    baselineSuite: baseline.suite || null,
    candidateSuite: candidate.suite || null,
    scoreDelta,
    passedCasesDelta: (candidate.summary && candidate.summary.passedCases || 0)
      - (baseline.summary && baseline.summary.passedCases || 0),
    resolvedIssueCodes,
    regressionIssueCodes,
    verdict,
  };
}

function applyGate(report, minScore) {
  const reasons = [];
  if (report.summary.criticalIssues > 0) reasons.push('critical_issues');
  if (report.summary.deterministicScore < minScore) reasons.push('score_below_threshold');
  return {
    ...report,
    status: reasons.length === 0 ? 'completed' : 'failed',
    gate: {
      passed: reasons.length === 0,
      minScore,
      reasons,
    },
  };
}

function createHumanLensHarness(options = {}) {
  const mode = normalizeMode(options.mode || process.env.ECHO_HUMAN_EVAL);
  const reportDir = options.reportDir || null;
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 80;

  async function runSuite(suite, runOptions = {}) {
    if (mode === 'off') {
      return {
        status: 'skipped',
        mode,
        suite: suite && suite.name ? suite.name : null,
        cases: 0,
      };
    }

    const respond = runOptions.respond;
    const cases = validateSuite(suite);
    const caseResults = [];
    for (const scenario of cases) {
      const output = typeof respond === 'function'
        ? await respond(scenario)
        : scenario.output;
      caseResults.push(inspectCase(scenario, output));
    }
    markMetamorphicRepetition(caseResults);
    const baseReport = buildReport({ mode, suite: suite || {}, caseResults });
    const report = mode === 'gate' ? applyGate(baseReport, minScore) : baseReport;
    const artifacts = writeArtifacts(report, reportDir, now);
    return artifacts ? { ...report, artifacts } : report;
  }

  return {
    mode,
    runSuite,
    compareReports,
  };
}

module.exports = {
  createHumanLensHarness,
  validateHumanLensSuite,
};
