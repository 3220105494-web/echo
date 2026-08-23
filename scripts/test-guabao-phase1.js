#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const python = process.env.ECHO_PYTHON || path.join(root, '.venv311', 'Scripts', 'python.exe');
const worker = path.join(root, '.claude', 'skills', 'echo', 'tools', 'tts_worker.py');
const outDir = path.join(root, '.codex_tmp', 'phase1-voice');
const xvec = /^(1|true|yes)$/i.test(process.env.ECHO_GUABAO_LONG_XVECTOR_ONLY || '');
const cases = [
  { id: 'short-reaction', mood: 'coquettish', intensity: 0.78, warmth: 1.0, text: '嘿嘿' },
  { id: 'long-casual', mood: 'calm', intensity: 0.35, warmth: 0.8, text: '刚下班回来，瘫着呢' },
  { id: 'long-care', mood: 'worried', intensity: 0.7, warmth: 0.7, text: '你今天是不是又忘记吃饭了，先去弄点东西吃' },
  { id: 'long-emotion', mood: 'happy', intensity: 0.8, warmth: 1.0, text: '你怎么又这样呀，我都快要被你气笑了' },
];

fs.mkdirSync(outDir, { recursive: true });
const child = spawn(python, [worker], {
  cwd: root,
  env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});
let buffer = '';
let stderr = '';
let queue = cases.map((item, index) => ({
  ...item,
  index,
  outputPath: path.join(outDir, `${xvec ? 'xvec' : 'icl'}-${item.id}.wav`),
}));
let results = [];
let ready = false;
const started = Date.now();
let currentStarted = 0;

function finish(code, extra = {}) {
  try { child.kill(); } catch (_) {}
  console.log(JSON.stringify({
    mode: xvec ? 'x-vector-only-long' : 'icl-neutral-long',
    elapsedSeconds: Number(((Date.now() - started) / 1000).toFixed(2)),
    results,
    stderrHead: stderr.slice(0, 2000),
    ...extra,
  }, null, 2));
  process.exit(code);
}

function sendNext() {
  const item = queue.shift();
  if (!item) return finish(0);
  currentStarted = Date.now();
  child.stdin.write(JSON.stringify({
    id: item.id,
    slug: 'guabao',
    mood: item.mood,
    intensity: item.intensity,
    warmth: item.warmth,
    text: item.text,
    outputPath: item.outputPath,
  }) + '\n');
}

child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
child.stdout.on('data', chunk => {
  buffer += chunk.toString('utf8');
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch (_) { continue; }
    if (message.type === 'fatal') finish(1, { error: message.error });
    if (message.type === 'ready' && !ready) {
      ready = true;
      sendNext();
    }
    if (message.type === 'result') {
      const item = cases.find(entry => entry.id === message.id);
      results.push({
        id: message.id,
        text: item && item.text,
        ok: message.ok,
        seconds: Number(((Date.now() - currentStarted) / 1000).toFixed(2)),
        bytes: message.outputPath && fs.existsSync(message.outputPath) ? fs.statSync(message.outputPath).size : 0,
        prosody: message.prosody || null,
        error: message.error || null,
      });
      if (!message.ok) finish(1, { error: message.error });
      sendNext();
    }
  }
});
child.on('exit', code => {
  if (results.length !== cases.length) finish(code || 1, { error: `worker exited ${code}` });
});
setTimeout(() => finish(2, { error: 'timeout' }), 240000);
