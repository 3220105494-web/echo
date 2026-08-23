'use strict';

const fs = require('fs');
const path = require('path');
const { readWavInfo } = require('../server/services/voice-audio-quality');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = process.env.GUABAO_VOICE_SOURCE || path.join(ROOT, 'private', 'guabao', 'voices');
const OUTPUT = path.join(
  ROOT, '.claude', 'skills', 'echo', 'echoes', 'guabao', 'knowledge', 'voice', 'corpus-transcripts-v1.json',
);
const BASE_URL = process.env.ECHO_TEST_BASE_URL || 'http://127.0.0.1:3466';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function transcribe(filePath, attempt = 1) {
  const audio = fs.readFileSync(filePath);
  try {
    const response = await fetch(`${BASE_URL}/api/characters/guabao/asr-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audio: `data:audio/wav;base64,${audio.toString('base64')}`,
        mimeType: 'audio/wav',
        diagnosticOnly: true,
        clientMeta: { kind: 'prosody_corpus_transcript', file: path.basename(filePath) },
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    return result;
  } catch (error) {
    if (attempt < 3) {
      await sleep(500 * attempt);
      return transcribe(filePath, attempt + 1);
    }
    throw error;
  }
}

async function main() {
  const files = fs.readdirSync(SOURCE_DIR)
    .filter(name => name.toLowerCase().endsWith('.wav'))
    .sort((left, right) => left.localeCompare(right, 'zh-CN'));
  if (!files.length) throw new Error(`no WAV files in ${SOURCE_DIR}`);
  const existing = fs.existsSync(OUTPUT) ? JSON.parse(fs.readFileSync(OUTPUT, 'utf8')) : { items: [] };
  const cache = new Map((existing.items || []).map(item => [item.file, item]));
  let completed = 0;
  for (const file of files) {
    const filePath = path.join(SOURCE_DIR, file);
    const stat = fs.statSync(filePath);
    const cached = cache.get(file);
    if (cached && cached.bytes === stat.size && cached.asrVersion === 1) {
      completed += 1;
      continue;
    }
    let record;
    try {
      const result = await transcribe(filePath);
      record = {
        file,
        bytes: stat.size,
        durationSeconds: Number(readWavInfo(filePath).durationSeconds.toFixed(3)),
        asrVersion: 1,
        accepted: Boolean(result.accepted),
        text: String(result.text || '').trim(),
        rejectReason: result.rejectReason || null,
        noSpeechProb: Number(result.noSpeechProb || 0),
        avgLogprob: Number(result.avgLogprob || 0),
        cjkCount: Number(result.cjkCount || 0),
      };
    } catch (error) {
      record = {
        file,
        bytes: stat.size,
        durationSeconds: Number(readWavInfo(filePath).durationSeconds.toFixed(3)),
        asrVersion: 1,
        accepted: false,
        text: '',
        rejectReason: 'request_failed',
        error: error.message,
      };
    }
    cache.set(file, record);
    completed += 1;
    if (completed % 20 === 0 || completed === files.length) {
      console.log(`transcribed ${completed}/${files.length}`);
      const items = files.map(name => cache.get(name)).filter(Boolean);
      fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
      fs.writeFileSync(OUTPUT, JSON.stringify({
        version: 1,
        generatedAt: new Date().toISOString(),
        sourceDirectory: SOURCE_DIR,
        files: files.length,
        accepted: items.filter(item => item.accepted).length,
        rejected: items.filter(item => !item.accepted).length,
        items,
      }, null, 2));
    }
  }
  const items = files.map(name => cache.get(name)).filter(Boolean);
  console.log(JSON.stringify({
    ok: true,
    files: files.length,
    accepted: items.filter(item => item.accepted).length,
    rejected: items.filter(item => !item.accepted).length,
    output: OUTPUT,
  }));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
