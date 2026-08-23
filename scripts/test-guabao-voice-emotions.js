#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const python = process.env.ECHO_PYTHON || path.join(root, '.venv311', 'Scripts', 'python.exe');
const workerPath = path.join(root, '.claude', 'skills', 'echo', 'tools', 'tts_worker.py');
const outputDir = path.join(root, '.codex_tmp', 'guabao-voice-tests');
const timeoutMs = Number(process.env.ECHO_TTS_TEST_TIMEOUT_MS || 8 * 60 * 1000);

const cases = [
  { mood: 'calm', text: '嗯，今天还行' },
  { mood: 'happy', text: '哈哈哈哈真的啊' },
  { mood: 'worried', text: '你先去吃点东西' },
  { mood: 'angry', text: '你咋又这样啊' },
  { mood: 'coquettish', text: '好好好，知道了' },
];

fs.mkdirSync(outputDir, { recursive: true });
const child = spawn(python, [workerPath], {
  cwd: root,
  env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buffer = '';
let stderr = '';
let index = 0;
let active = null;
const results = [];
const startedAt = Date.now();

function finish(code, error) {
  clearTimeout(timer);
  try { child.kill(); } catch (e) {}
  console.log(JSON.stringify({
    ok: code === 0,
    error: error || null,
    seconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
    outputDir,
    results,
    stderrTail: stderr.slice(-2500),
  }, null, 2));
  process.exit(code);
}

function sendNext() {
  if (index >= cases.length) return finish(0);
  const item = cases[index];
  const outputPath = path.join(outputDir, `${String(index + 1).padStart(2, '0')}-${item.mood}.wav`);
  active = { ...item, outputPath, startedAt: Date.now() };
  child.stdin.write(JSON.stringify({
    id: `guabao_${index}`,
    slug: 'guabao',
    mood: item.mood,
    text: item.text,
    outputPath,
  }) + '\n');
}

const timer = setTimeout(() => finish(2, 'timeout'), timeoutMs);

child.stderr.on('data', chunk => { stderr += chunk.toString('utf-8'); });
child.stdout.on('data', chunk => {
  buffer += chunk.toString('utf-8');
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let event;
    try { event = JSON.parse(line); } catch (e) { continue; }
    if (event.type === 'ready') {
      sendNext();
      continue;
    }
    if (event.type === 'fatal') return finish(1, event.error || 'worker fatal');
    if (event.type !== 'result' || !active) continue;
    const exists = fs.existsSync(active.outputPath);
    results.push({
      mood: active.mood,
      text: active.text,
      outputPath: active.outputPath,
      ok: !!event.ok && exists,
      bytes: exists ? fs.statSync(active.outputPath).size : 0,
      seconds: Number(((Date.now() - active.startedAt) / 1000).toFixed(2)),
      error: event.error || null,
    });
    if (!event.ok || !exists) return finish(1, event.error || 'missing output');
    index += 1;
    active = null;
    sendNext();
  }
});

child.on('exit', code => {
  if (results.length < cases.length) finish(code || 1, `worker exited ${code}`);
});
