const fs = require('fs');
const path = require('path');

const { createHumanLensHarness } = require('../server/evaluation/human-lens-harness');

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

function publicResult(report) {
  return {
    status: report.status,
    mode: report.mode,
    suite: report.suite,
    suiteVersion: report.suiteVersion,
    summary: report.summary,
    issues: report.issues,
    manualReviewQueue: report.manualReviewQueue,
    gate: report.gate,
    artifacts: report.artifacts,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input) {
    throw new Error('缺少 --input <captured-suite.json>');
  }

  const inputPath = path.resolve(args.input);
  const reportDir = path.resolve(
    args['report-dir'] || path.join(process.cwd(), '.codex_tmp', 'human-lens-reports'),
  );
  const suite = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const harness = createHumanLensHarness({
    mode: args.mode || 'report',
    reportDir,
    minScore: args['min-score'] === undefined ? undefined : Number(args['min-score']),
  });
  const report = await harness.runSuite(suite);
  process.stdout.write(`${JSON.stringify(publicResult(report), null, 2)}\n`);
  if (report.status === 'failed') process.exitCode = 1;
}

main().catch(error => {
  process.stderr.write(`HumanLens failed: ${error.message}\n`);
  process.exitCode = 2;
});
