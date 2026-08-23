#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const python = process.env.ECHO_PYTHON || path.join(root, '.venv311', 'Scripts', 'python.exe');
const worker = path.join(root, '.claude', 'skills', 'echo', 'tools', 'tts_worker.py');
const outDir = path.join(root, '.codex_tmp');
const outPath = path.join(outDir, `tts_direct_xiaoyu_${Date.now()}.wav`);
const timeoutMs = Number(process.env.ECHO_TTS_TEST_TIMEOUT_MS || 180000);

fs.mkdirSync(outDir, { recursive: true });

const env = {
  ...process.env,
  PYTHONIOENCODING: 'utf-8',
};

const child = spawn(python, [worker], {
  cwd: root,
  env,
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});

let stdout = '';
let stderr = '';
let readyAt = null;
let requestAt = null;
let done = false;

function finish(code, payload = {}) {
  if (done) return;
  done = true;
  try { child.kill(); } catch (e) {}
  const exists = fs.existsSync(outPath);
  const result = {
    code,
    ...payload,
    outputPath: outPath,
    outputExists: exists,
    outputBytes: exists ? fs.statSync(outPath).size : 0,
    stderrHead: stderr.slice(0, 3000),
  };
  console.log(JSON.stringify(result, null, 2));
  process.exit(code);
}

const timer = setTimeout(() => {
  finish(2, {
    error: 'timeout',
    readySeconds: readyAt ? Number(((readyAt - startAt) / 1000).toFixed(3)) : null,
    synthSeconds: requestAt ? Number(((Date.now() - requestAt) / 1000).toFixed(3)) : null,
  });
}, timeoutMs);

const startAt = Date.now();

child.stderr.on('data', chunk => {
  stderr += chunk.toString('utf-8');
});

child.stdout.on('data', chunk => {
  stdout += chunk.toString('utf-8');
  let idx;
  while ((idx = stdout.indexOf('\n')) >= 0) {
    const line = stdout.slice(0, idx).trim();
    stdout = stdout.slice(idx + 1);
    if (!line) continue;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      continue;
    }

    if (msg.type === 'ready') {
      readyAt = Date.now();
      requestAt = Date.now();
      child.stdin.write(JSON.stringify({
        id: 'direct_test',
        slug: 'xiaoyu',
        text: '宝宝我在呢，慢慢说。',
        outputPath: outPath,
        instruct: '用自然、温柔、像真人电话里轻声回应的少女语气说，短句，别像播音腔',
      }) + '\n');
      return;
    }

    if (msg.type === 'fatal') {
      clearTimeout(timer);
      finish(1, { error: msg.error, readySeconds: null, synthSeconds: null });
      return;
    }

    if (msg.type === 'result') {
      clearTimeout(timer);
      const now = Date.now();
      finish(msg.ok ? 0 : 1, {
        workerResult: msg,
        readySeconds: readyAt ? Number(((readyAt - startAt) / 1000).toFixed(3)) : null,
        synthSeconds: requestAt ? Number(((now - requestAt) / 1000).toFixed(3)) : null,
      });
      return;
    }
  }
});

child.on('exit', code => {
  clearTimeout(timer);
  if (!done) finish(code || 1, { error: `worker exited ${code}` });
});
