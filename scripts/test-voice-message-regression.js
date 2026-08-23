#!/usr/bin/env node
const fs = require('fs');
const http = require('http');
const path = require('path');

const root = path.resolve(__dirname, '..');
const baseUrl = process.env.ECHO_TEST_BASE_URL || 'http://localhost:3466';
const slug = process.env.ECHO_TEST_SLUG || 'xiaoyu';
const samplePath = process.env.ECHO_TEST_SAMPLE
  || path.join(root, '.claude', 'skills', 'echo', 'echoes', slug, 'data', 'voice_model', 'samples', 'sample_1.wav');

function request(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = body ? Buffer.from(body) : null;
    const req = http.request({
      method,
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      headers: {
        ...(payload ? { 'Content-Length': payload.length } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function json(method, url, payload) {
  const res = await request(method, url, payload ? JSON.stringify(payload) : null, {
    'Content-Type': 'application/json; charset=utf-8',
  });
  let data = null;
  try {
    data = JSON.parse(res.body.toString('utf8'));
  } catch (e) {
    throw new Error(`${method} ${url} returned non-json status=${res.status} body=${res.body.toString('utf8').slice(0, 160)}`);
  }
  return { res, data };
}

function makeSilenceWavBase64(seconds = 1, sampleRate = 16000) {
  const samples = Math.floor(seconds * sampleRate);
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf.toString('base64');
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const report = [];

  const providers = await json('GET', `${baseUrl}/api/speech/providers`);
  assert(providers.res.status === 200, 'speech provider status should be 200');
  assert(providers.data.providers && providers.data.providers.asr, 'provider status should include ASR provider');
  assert(providers.data.providers.llm && providers.data.providers.voiceLlm && providers.data.providers.tts, 'provider status should include LLM, voice LLM and TTS providers');
  assert(providers.data.providers.volcengineAsr && Array.isArray(providers.data.providers.volcengineAsr.missing), 'provider status should include Volcengine ASR readiness');
  assert(providers.data.providers.volcengineTts && Array.isArray(providers.data.providers.volcengineTts.missing), 'provider status should include Volcengine TTS readiness');
  report.push({
    name: 'speech providers',
    asr: providers.data.providers.asr.provider,
    llm: providers.data.providers.llm.provider,
    voiceLlm: providers.data.providers.voiceLlm.provider,
    tts: providers.data.providers.tts.provider,
    volcengineAsrConfigured: providers.data.providers.volcengineAsr.configured,
    volcengineTtsConfigured: providers.data.providers.volcengineTts.configured,
  });

  const manifest = await json('GET', `${baseUrl}/api/characters/${slug}/voice-cache/manifest`);
  assert(manifest.res.status === 200, 'manifest status should be 200');
  const readyPhrases = (manifest.data.phrases || []).filter(item => item.exists && item.url);
  assert(readyPhrases.length >= 4, 'voice cache should contain at least 4 ready phrases');
  report.push({ name: 'voice-cache manifest', readyPhrases: readyPhrases.length });

  assert(fs.existsSync(samplePath), `sample audio not found: ${samplePath}`);
  const sampleAudio = fs.readFileSync(samplePath).toString('base64');
  const normalAttempts = [];
  let normal = null;
  let normalSuccess = null;
  let normalMs = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const t0 = Date.now();
    normal = await json('POST', `${baseUrl}/api/characters/${slug}/voice-message`, {
      audio: sampleAudio,
      mimeType: 'audio/wav',
      fast: true,
      voiceMode: 'edge',
      clientMeta: {
        source: 'regression',
        preRollMs: 650,
        stopReason: 'fixture',
        blobBytes: Buffer.byteLength(sampleAudio, 'base64'),
      },
      history: [],
    });
    normalMs = Date.now() - t0;
    normalAttempts.push({
      attempt,
      wallMs: normalMs,
      totalMs: normal.data.latency && normal.data.latency.totalMs,
      asrMs: normal.data.latency && normal.data.latency.asrMs,
      llmMs: normal.data.latency && normal.data.latency.llmMs,
      ttsMs: normal.data.latency && normal.data.latency.ttsMs,
      voiceStatus: normal.data.voiceStatus,
    });
    const successfulAttempt =
      normal.res.status === 200
      && ['dynamic_ready', 'clone_fallback_ready', 'cache_fallback_ready'].includes(normal.data.voiceStatus)
      && normal.data.replyAudioUrl
      && normal.data.latency
      && (normal.data.voiceStatus === 'dynamic_ready'
        ? normal.data.latency.totalMs < 8000
        : normal.data.latency.totalMs < 18000);
    if (successfulAttempt) {
      normalSuccess = { normal, normalMs };
      break;
    }
  }
  if (normalSuccess) {
    normal = normalSuccess.normal;
    normalMs = normalSuccess.normalMs;
  }
  assert(
    normal.res.status === 200,
    `normal voice-message status should be 200; status=${normal.res.status}; error=${normal.data && normal.data.error || 'unknown'}`,
  );
  assert(normal.data.text && /[\u3400-\u9fff]/.test(normal.data.text), 'normal ASR should return Chinese text');
  const readyVoiceStatuses = new Set(['dynamic_ready', 'clone_fallback_ready', 'cache_fallback_ready']);
  assert(normalAttempts.some(item => readyVoiceStatuses.has(item.voiceStatus)), 'normal fast voice should return dynamic_ready, clone_fallback_ready, or cache_fallback_ready on at least one retry');
  assert(readyVoiceStatuses.has(normal.data.voiceStatus), 'last normal fast voice attempt should return a playable dynamic or clone fallback voice');
  assert(normal.data.replyAudioUrl, 'normal response should include replyAudioUrl');
  assert(normal.data.asr && normal.data.asr.inputAudioUrl, 'normal response should include ASR inputAudioUrl');
  assert(normal.data.asr.clientMeta && normal.data.asr.clientMeta.source === 'regression', 'normal response should echo clientMeta');
  assert(
    normal.data.latency && normalAttempts.some(item => (
      (item.voiceStatus === 'dynamic_ready' && item.totalMs < 8000)
      || ((item.voiceStatus === 'clone_fallback_ready' || item.voiceStatus === 'cache_fallback_ready') && item.totalMs < 18000)
    )),
    'normal response should stay under 8s with Edge TTS, or under 18s with local/cache fallback'
  );
  report.push({
    name: 'voice-message normal',
    wallMs: normalMs,
    totalMs: normal.data.latency.totalMs,
    asrMs: normal.data.latency.asrMs,
    llmMs: normal.data.latency.llmMs,
    ttsMs: normal.data.latency.ttsMs,
    voiceStatus: normal.data.voiceStatus,
    attempts: normalAttempts,
  });

  const audioUrl = new URL(normal.data.replyAudioUrl, baseUrl).toString();
  const audio = await request('GET', audioUrl);
  assert(audio.status === 200, 'reply audio status should be 200');
  assert((audio.headers['content-type'] || '').includes('audio/'), 'reply audio content-type should be audio');
  assert(audio.body.length > 10000, 'reply audio should not be empty');
  report.push({ name: 'reply audio route', status: audio.status, bytes: audio.body.length, type: audio.headers['content-type'] });

  const inputAudioUrl = new URL(normal.data.asr.inputAudioUrl, baseUrl).toString();
  const inputAudio = await request('GET', inputAudioUrl);
  assert(inputAudio.status === 200, 'input audio status should be 200');
  assert((inputAudio.headers['content-type'] || '').includes('audio/'), 'input audio content-type should be audio');
  assert(inputAudio.body.length > 1000, 'input audio should not be empty');
  report.push({ name: 'input audio route', status: inputAudio.status, bytes: inputAudio.body.length, type: inputAudio.headers['content-type'] });

  const inputs = await json('GET', `${baseUrl}/api/characters/${slug}/voice-inputs?limit=10`);
  const inputItem = (inputs.data.items || []).find(item => item.file === normal.data.asr.inputAudioFile);
  assert(inputItem && inputItem.clientMeta && inputItem.clientMeta.source === 'regression', 'voice-inputs should persist clientMeta');
  report.push({ name: 'voice-inputs metadata', file: inputItem.file, clientMetaSource: inputItem.clientMeta.source });

  const analysis = await json('GET', `${baseUrl}/api/characters/${slug}/voice-inputs/analysis?limit=10`);
  const analysisItem = (analysis.data.items || []).find(item => item.file === normal.data.asr.inputAudioFile);
  assert(analysis.res.status === 200, 'voice-inputs analysis status should be 200');
  assert(analysis.data.summary && typeof analysis.data.summary.total === 'number', 'voice-inputs analysis should include summary');
  assert(analysisItem && Array.isArray(analysisItem.diagnosis), 'voice-inputs analysis should include item diagnosis');
  report.push({ name: 'voice-inputs analysis', total: analysis.data.summary.total, diagnosis: analysisItem.diagnosis });

  const t1 = Date.now();
  const silence = await json('POST', `${baseUrl}/api/characters/${slug}/voice-message`, {
    audio: makeSilenceWavBase64(),
    mimeType: 'audio/wav',
    fast: true,
    voiceMode: 'edge',
    history: [],
  });
  const silenceMs = Date.now() - t1;
  assert(silence.res.status === 200, 'silence voice-message status should be 200');
  assert(silence.data.error === 'transcribe_failed', 'silence should be rejected as transcribe_failed');
  assert(silence.data.voiceStatus === 'cache_ready', 'silence prompt should use cached original voice');
  assert(!silence.data.text, 'silence should not leak prompt text as transcript');
  report.push({
    name: 'voice-message silence',
    wallMs: silenceMs,
    totalMs: silence.data.latency.totalMs,
    voiceStatus: silence.data.voiceStatus,
    error: silence.data.error,
    noSpeechProb: silence.data.asr && silence.data.asr.noSpeechProb,
  });

  console.log(JSON.stringify({ ok: true, baseUrl, slug, report }, null, 2));
}

main().catch(err => {
  console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
  process.exit(1);
});
