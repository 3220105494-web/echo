const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const python = process.env.ECHO_PYTHON || path.join(root, '.venv311', 'Scripts', 'python.exe');
const worker = path.join(root, '.claude', 'skills', 'echo', 'tools', 'cosyvoice_tts_worker.py');
const voiceDir = path.join(root, '.claude', 'skills', 'echo', 'echoes', 'guabao', 'data', 'voice_model');
const outputDir = path.join(root, '.codex_tmp', 'cosyvoice-ab');
fs.mkdirSync(outputDir, { recursive: true });

const refAudio = path.join(voiceDir, 'samples', 'sample_0.wav');
const cases = [
  { name: 'calm', mood: 'calm', intensity: 0.35, warmth: 0.75, text: '刚下班回来，躺着歇一会儿呢。' },
  { name: 'happy', mood: 'happy', intensity: 0.8, warmth: 0.95, text: '你今天怎么这么会说话呀，听得我都笑了。' },
  { name: 'coquettish', mood: 'coquettish', intensity: 0.78, warmth: 1, text: '那你哄哄我嘛，我今天真的有点累。' },
];

if (!fs.existsSync(refAudio)) throw new Error(`missing reference: ${refAudio}`);

const child = spawn(python, [worker], {
  cwd: root,
  windowsHide: true,
  env: {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    COSYVOICE_ROOT: process.env.COSYVOICE_ROOT || path.resolve(root, '..', 'CosyVoice'),
    COSYVOICE_MODEL_DIR: process.env.COSYVOICE_MODEL_DIR || path.resolve(root, '..', 'CosyVoice', 'pretrained_models', 'Fun-CosyVoice3-0.5B'),
  },
});

let buffer = '';
let ready = false;
let index = 0;
const startedAt = Date.now();
let readinessTimer = null;

function sendNext() {
  if (index >= cases.length) {
    console.log(JSON.stringify({ ok: true, provider: 'cosyvoice', cases: cases.map(item => ({ name: item.name, output: path.join(outputDir, `${item.name}.wav`) })), elapsedMs: Date.now() - startedAt }, null, 2));
    if (readinessTimer) clearTimeout(readinessTimer);
    child.kill();
    return;
  }
  const item = cases[index++];
  child.stdin.write(JSON.stringify({
    id: `case_${index}`,
    slug: 'guabao',
    text: item.text,
    outputPath: path.join(outputDir, `${item.name}.wav`),
    promptAudio: refAudio,
    promptText: '是的，理论上应该是可以的，但是我找不到地方住。',
    mood: item.mood,
    intensity: item.intensity,
    warmth: item.warmth,
  }) + '\n');
}

child.stdout.on('data', chunk => {
  buffer += chunk.toString('utf8');
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === 'ready') { ready = true; console.log('READY', JSON.stringify(msg)); sendNext(); }
    if (msg.type === 'result') {
      console.log('RESULT', JSON.stringify(msg));
      if (!msg.ok) { console.error('CosyVoice case failed'); child.kill(); process.exitCode = 1; return; }
      sendNext();
    }
    if (msg.type === 'fatal') { if (readinessTimer) clearTimeout(readinessTimer); console.error('FATAL', JSON.stringify(msg)); child.kill(); process.exitCode = 1; }
  }
});
child.stderr.on('data', chunk => process.stderr.write(`[worker] ${chunk}`));
child.on('error', error => { console.error(error); process.exitCode = 1; });
readinessTimer = setTimeout(() => {
  if (!ready) { console.error('CosyVoice worker did not become ready within 8 minutes'); child.kill(); process.exitCode = 1; }
}, 8 * 60 * 1000);
