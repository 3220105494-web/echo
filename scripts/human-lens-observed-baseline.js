const path = require('path');

const { createHumanLensHarness } = require('../server/evaluation/human-lens-harness');
const { createChatTraceCaptureAdapter } = require('../server/evaluation/chat-trace-capture-adapter');

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith('--')) {
      parsed[key] = next;
      index += 1;
    } else {
      parsed[key] = true;
    }
  }
  return parsed;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const traceFile = path.resolve(args.trace || path.join('.codex_tmp', 'logs', 'chat-trace.jsonl'));
  const reportDir = path.resolve(args['report-dir'] || path.join('.codex_tmp', 'human-lens-reports'));
  const slug = String(args.slug || 'guabao');
  const limit = Number(args.limit || 40);
  const adapter = createChatTraceCaptureAdapter({ traceFile });
  const suite = adapter.buildSuite({ slug, limit });
  const harness = createHumanLensHarness({ mode: args.mode || 'report', reportDir });
  const report = await harness.runSuite(suite);
  const output = {
    status: report.status,
    mode: report.mode,
    suite: report.suite,
    observedCases: suite.cases.length,
    malformedTraceLines: suite.malformedTraceLines,
    summary: report.summary,
    issues: report.issues,
    manualReviewCount: report.manualReviewQueue.length,
    artifacts: report.artifacts,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  if (report.status === 'failed') process.exitCode = 1;
}

main().catch(error => {
  process.stderr.write(`HumanLens observed baseline failed: ${error.message}\n`);
  process.exitCode = 2;
});
