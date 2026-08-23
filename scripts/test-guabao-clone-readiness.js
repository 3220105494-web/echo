#!/usr/bin/env node
const fs = require('fs');
const http = require('http');
const path = require('path');

const root = path.resolve(__dirname, '..');
const roleDir = path.join(root, '.claude', 'skills', 'echo', 'echoes', 'guabao');
const metaPath = path.join(roleDir, 'meta.json');
const voiceMetaPath = path.join(roleDir, 'data', 'voice_model', 'meta.json');
const referencePath = path.join(roleDir, 'data', 'voice_model', 'reference.wav');
const baseUrl = process.env.ECHO_TEST_BASE_URL || 'http://localhost:3466';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function postJson(url, payload) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      method: 'POST',
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      timeout: 180000,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        contentType: res.headers['content-type'] || '',
        body: Buffer.concat(chunks),
      }));
    });
    req.on('timeout', () => req.destroy(new Error('strict clone request timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

async function main() {
  const roleMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const voiceMeta = JSON.parse(fs.readFileSync(voiceMetaPath, 'utf8'));
  const messageMode = roleMeta.ui_settings?.voiceMessageMode;

  assert(fs.existsSync(referencePath), 'guabao reference.wav is missing');
  assert((voiceMeta.audio_count || 0) >= 4, 'guabao clone has fewer than 4 training samples');
  assert(messageMode === 'random' || messageMode === 'all', `guabao voice messages are disabled: ${messageMode}`);

  const startedAt = Date.now();
  const response = await postJson(`${baseUrl}/api/tts`, {
    text: '嗯，今天还行，你先去吃点东西',
    slug: 'guabao',
    voiceMode: 'clone',
  });

  assert(response.status === 200, `strict clone returned HTTP ${response.status}: ${response.body.toString('utf8').slice(0, 160)}`);
  assert(response.contentType.includes('audio/wav'), `strict clone returned ${response.contentType || 'unknown content type'}`);
  assert(response.body.length > 10000, `strict clone audio is too small: ${response.body.length} bytes`);

  console.log(JSON.stringify({
    ok: true,
    messageMode,
    samples: voiceMeta.audio_count,
    contentType: response.contentType,
    bytes: response.body.length,
    seconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
  }, null, 2));
}

main().catch(error => {
  console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exit(1);
});
