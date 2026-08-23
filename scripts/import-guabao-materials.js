#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = process.env.GUABAO_SOURCE_DIR || path.join(ROOT, 'private', 'guabao', 'materials');
const ROLE_DIR = path.join(ROOT, '.claude', 'skills', 'echo', 'echoes', 'guabao');
const TEXT_DIR = path.join(ROLE_DIR, 'knowledge', 'chats');
const XHS_DIR = path.join(ROLE_DIR, 'knowledge', 'xiaohongshu');
const WORK_AUDIO_DIR = path.join(ROOT, '.codex_tmp', 'guabao-audio');
const MANIFEST_PATH = path.join(ROLE_DIR, 'data', 'import_manifest.json');
const META_PATH = path.join(ROLE_DIR, 'meta.json');
const VOICE_TOOL = path.join(ROOT, '.claude', 'skills', 'echo', 'tools', 'voice_clone.py');
const PROJECT_PYTHON = path.join(ROOT, '.venv311', 'Scripts', 'python.exe');

const TEXT_EXTS = new Set(['.txt', '.md', '.csv', '.json', '.html', '.htm']);
const AUDIO_EXTS = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.opus', '.aac', '.flac', '.webm']);

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...walk(full));
    else if (entry.isFile()) result.push(full);
  }
  return result;
}

function safeName(file, index) {
  const ext = path.extname(file).toLowerCase();
  const base = path.basename(file, ext)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .slice(0, 80) || `source_${index + 1}`;
  return `${String(index + 1).padStart(3, '0')}_${base}${ext}`;
}

function isXiaohongshuMaterial(file) {
  const normalized = file.toLowerCase();
  return normalized.includes('小红书')
    || normalized.includes('xiaohongshu')
    || normalized.includes('xhs')
    || normalized.includes('瓜瓜椰');
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

function updateJson(file, updater) {
  const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const next = updater(current) || current;
  fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
}

function main() {
  fs.mkdirSync(TEXT_DIR, { recursive: true });
  fs.mkdirSync(XHS_DIR, { recursive: true });
  fs.mkdirSync(WORK_AUDIO_DIR, { recursive: true });

  const files = walk(SOURCE_DIR);
  const textFiles = files.filter(file => TEXT_EXTS.has(path.extname(file).toLowerCase()));
  const audioFiles = files.filter(file => AUDIO_EXTS.has(path.extname(file).toLowerCase()));
  const ignoredFiles = files.filter(file => !TEXT_EXTS.has(path.extname(file).toLowerCase()) && !AUDIO_EXTS.has(path.extname(file).toLowerCase()));

  const importedText = textFiles.map((file, index) => {
    const destinationDir = isXiaohongshuMaterial(file) ? XHS_DIR : TEXT_DIR;
    const dest = path.join(destinationDir, safeName(file, index));
    fs.copyFileSync(file, dest);
    return path.relative(ROLE_DIR, dest).replace(/\\/g, '/');
  });

  const normalizedAudio = [];
  const audioFailures = [];
  audioFiles.forEach((file, index) => {
    const dest = path.join(WORK_AUDIO_DIR, `source_${String(index + 1).padStart(3, '0')}.wav`);
    const result = run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '24000', '-sample_fmt', 's16', dest]);
    if (result.status === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 1000) normalizedAudio.push(dest);
    else audioFailures.push({ file, error: String(result.stderr || `ffmpeg exited ${result.status}`).trim() });
  });

  let training = { attempted: false, success: false, output: '' };
  if (normalizedAudio.length) {
    const python = process.env.ECHO_PYTHON || PROJECT_PYTHON;
    const result = run(python, [VOICE_TOOL, 'train', 'guabao', ...normalizedAudio], { timeout: 30 * 60 * 1000 });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    training = { attempted: true, success: result.status === 0 && output.includes('TRAIN_OK'), output: output.slice(-4000) };
  }

  const scannedAt = new Date().toISOString();
  const status = files.length === 0
    ? 'source_directory_empty'
    : audioFiles.length > 0 && !training.success
      ? 'voice_training_failed'
      : 'imported';

  const manifest = {
    source_directory: SOURCE_DIR,
    allowed_extensions: [...TEXT_EXTS, ...AUDIO_EXTS],
    text_files: textFiles,
    audio_files: audioFiles,
    ignored_files: ignoredFiles,
    imported_text_files: importedText,
    normalized_audio_files: normalizedAudio,
    audio_failures: audioFailures,
    training: {
      attempted: training.attempted,
      success: training.success,
      output: training.output,
    },
    last_scan: scannedAt,
    status,
  };
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), 'utf8');

  updateJson(META_PATH, meta => ({
    ...meta,
    updated_at: scannedAt,
    knowledge_sources: [...new Set([
      ...(Array.isArray(meta.knowledge_sources) ? meta.knowledge_sources : []),
      ...importedText,
    ])],
    voice_sample_count: normalizedAudio.length,
    material_status: status,
  }));

  console.log(JSON.stringify({
    ok: status !== 'voice_training_failed',
    status,
    sourceDirectory: SOURCE_DIR,
    textFiles: textFiles.length,
    audioFiles: audioFiles.length,
    ignoredFiles: ignoredFiles.length,
    normalizedAudio: normalizedAudio.length,
    voiceTraining: training.success,
  }, null, 2));
  if (status === 'voice_training_failed') process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exitCode = 1;
}
