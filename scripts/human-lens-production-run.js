const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { createHumanLensHarness } = require('../server/evaluation/human-lens-harness');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_CHARACTER = path.join(
  ROOT,
  '.claude',
  'skills',
  'echo',
  'echoes',
  'guabao',
);
const RUN_TAG = String(process.env.ECHO_HUMAN_RUN_TAG || 'v06-final-r9').replace(/[^a-zA-Z0-9_-]/g, '-');
const RUN_ROOT = path.join(ROOT, '.codex_tmp', 'human-lens-production', RUN_TAG);
const ECHOES_ROOT = path.join(RUN_ROOT, 'echoes');
const CHARACTER_ROOT = path.join(ECHOES_ROOT, 'guabao');
const REPORT_ROOT = path.join(RUN_ROOT, 'reports');
const SUITE_PATH = path.join(
  ROOT,
  'evaluation',
  'human-lens',
  'suites',
  'guabao-locked-text-v1.json',
);
const PORT = Number(process.env.ECHO_HUMAN_PRODUCTION_PORT || 3470);
const BASE_URL = `http://127.0.0.1:${PORT}`;

function copyCharacterFixture() {
  fs.mkdirSync(ECHOES_ROOT, { recursive: true });
  fs.cpSync(SOURCE_CHARACTER, CHARACTER_ROOT, {
    recursive: true,
    force: true,
    filter(source) {
      const relative = path.relative(SOURCE_CHARACTER, source);
      if (!relative) return true;
      const parts = relative.split(path.sep);
      if (parts.includes('voice_cache') || parts.includes('voice_msgs') || parts.includes('voice_inputs')) {
        return false;
      }
      return true;
    },
  });
}

function startIsolatedServer() {
  const electronBinary = require('electron');
  const logDir = path.join(RUN_ROOT, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const stdout = fs.openSync(path.join(logDir, 'server.stdout.log'), 'w');
  const stderr = fs.openSync(path.join(logDir, 'server.stderr.log'), 'w');
  return spawn(electronBinary, [path.join(ROOT, 'server', 'chat-server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      ECHO_ISOLATED_SERVER_PORT: String(PORT),
      ECHOES_DIR_ROOT: ECHOES_ROOT,
      ECHO_CHAT_TRACE_FILE: path.join(logDir, 'chat-trace.jsonl'),
      ECHO_REPLY_CHECKPOINT_FILE: path.join(RUN_ROOT, 'reply.sqlite'),
      ECHO_SHADOW_CHECKPOINT_FILE: path.join(RUN_ROOT, 'shadow.sqlite'),
      ECHO_REPLY_GRAPH_MODE: 'main',
      ECHO_SHADOW_GRAPH: '0',
    },
    stdio: ['ignore', stdout, stderr],
    windowsHide: true,
  });
}

async function waitForServer(child, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`隔离服务提前退出：${child.exitCode}`);
    }
    try {
      const response = await fetch(`${BASE_URL}/api/characters`);
      if (response.ok) return;
    } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('等待隔离服务启动超时');
}

function scenarioRequest(scenario) {
  const messages = Array.isArray(scenario.messages) ? scenario.messages : [];
  const lastUserIndex = messages.map(item => item.role).lastIndexOf('user');
  const active = lastUserIndex >= 0 ? messages[lastUserIndex] : { content: '' };
  return {
    message: String(active.content || ''),
    history: messages.slice(0, Math.max(0, lastUserIndex)),
    replyMode: 'instant',
  };
}

async function requestScenario(scenario) {
  const response = await fetch(`${BASE_URL}/api/characters/guabao/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(scenarioRequest(scenario)),
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(`${scenario.id} HTTP ${response.status}: ${body.error || 'unknown error'}`);
  }
  return {
    text: [body.reply, ...(Array.isArray(body.burstMessages) ? body.burstMessages : [])]
      .filter(Boolean)
      .join('\n\n'),
    trace: {
      operation: 'production_http',
      replyPath: 'reply_graph',
      schedule: body.schedule,
      mood: body.mood,
    },
  };
}

function publicReport(report) {
  return {
    status: report.status,
    suite: report.suite,
    suiteVersion: report.suiteVersion,
    summary: report.summary,
    issues: report.issues,
    manualReviewCount: report.manualReviewQueue.length,
    artifacts: report.artifacts,
  };
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 5_000)),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function main() {
  copyCharacterFixture();
  const suite = JSON.parse(fs.readFileSync(SUITE_PATH, 'utf8'));
  const child = startIsolatedServer();
  try {
    await waitForServer(child);
    const rawOutputs = [];
    const harness = createHumanLensHarness({ mode: 'report', reportDir: REPORT_ROOT });
    const report = await harness.runSuite(suite, {
      respond: async scenario => {
        const output = await requestScenario(scenario);
        rawOutputs.push({ caseId: scenario.id, text: output.text });
        process.stderr.write(`HumanLens production ${rawOutputs.length}/${suite.cases.length}\r`);
        return output;
      },
    });
    fs.mkdirSync(RUN_ROOT, { recursive: true });
    fs.writeFileSync(
      path.join(RUN_ROOT, 'private-raw-outputs.json'),
      `${JSON.stringify(rawOutputs, null, 2)}\n`,
      'utf8',
    );
    process.stderr.write('\n');
    process.stdout.write(`${JSON.stringify(publicReport(report), null, 2)}\n`);
  } finally {
    await stopServer(child);
  }
}

main().catch(error => {
  process.stderr.write(`HumanLens production failed: ${error.stack || error.message}\n`);
  process.exitCode = 1;
});
