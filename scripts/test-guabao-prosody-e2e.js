'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { evaluateVoiceDuration, readWavInfo } = require('../server/services/voice-audio-quality');

const ROOT = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT, '.codex_tmp', 'voice-qa');
const BASE_URL = process.env.ECHO_TEST_BASE_URL || 'http://127.0.0.1:3466';

const CASES = [
  { id: 'short', text: '馄饨和小菜', minimumSimilarity: 0.82, minimumBreaths: 0 },
  {
    id: 'long',
    text: '我今天下班以后先去买了点吃的，然后回家收拾了一下，结果直播差点迟到了',
    minimumSimilarity: 0.88,
    minimumBreaths: 1,
  },
];

async function synthesize(item) {
  const response = await fetch(`${BASE_URL}/api/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: item.text, slug: 'guabao', voiceMode: 'clone', ttsProvider: 'qwen' }),
  });
  const body = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200, `${item.id} TTS failed: ${body.toString('utf8').slice(0, 200)}`);
  const outputPath = path.join(OUTPUT_DIR, `guabao-${item.id}-fingerprint-v4.wav`);
  fs.writeFileSync(outputPath, body);
  const targetRate = Number(response.headers.get('x-tts-target-syllables-per-second'));
  const duration = readWavInfo(outputPath).durationSeconds;
  const durationGate = evaluateVoiceDuration({
    text: item.text,
    durationSeconds: duration,
    targetSyllablesPerSecond: targetRate,
  });
  const result = {
    id: item.id,
    outputPath,
    bytes: body.length,
    durationSeconds: Number(duration.toFixed(3)),
    provider: response.headers.get('x-tts-provider'),
    mood: response.headers.get('x-tts-mood'),
    fingerprintVersion: Number(response.headers.get('x-tts-prosody-fingerprint')),
    targetRate,
    rateSource: response.headers.get('x-tts-prosody-rate-source'),
    textLengthBucket: response.headers.get('x-tts-text-length-bucket'),
    emotionEvidenceFiles: Number(response.headers.get('x-tts-emotion-evidence-files')),
    breathCount: Number(response.headers.get('x-tts-breath-count') || 0),
    breathGroupUnits: Number(response.headers.get('x-tts-breath-group-units') || 0),
    similarity: Number(response.headers.get('x-tts-text-similarity')),
    transcript: decodeURIComponent(response.headers.get('x-tts-transcript') || ''),
    durationGate,
  };
  assert.equal(result.provider, 'qwen');
  assert(result.fingerprintVersion >= 4, `${item.id} did not use voice fingerprint v4`);
  assert(
    result.rateSource && result.rateSource.includes('semantic'),
    `${item.id} did not use semantic rate evidence: ${JSON.stringify(result)}`,
  );
  assert(result.targetRate >= 3 && result.targetRate <= 5.5, `${item.id} target rate is unsafe`);
  assert(result.similarity >= item.minimumSimilarity, `${item.id} ASR similarity ${result.similarity} is too low`);
  assert(
    result.breathCount >= item.minimumBreaths,
    `${item.id} breath count ${result.breathCount} is too low: ${JSON.stringify(result)}`,
  );
  assert(durationGate.accepted, `${item.id} duration gate failed`);
  return result;
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const results = [];
  for (const item of CASES) results.push(await synthesize(item));
  console.log(JSON.stringify({ ok: true, results }, null, 2));
}

main().catch(error => {
  console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exitCode = 1;
});
