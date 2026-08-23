#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const slug = process.env.ECHO_ANALYZE_SLUG || process.argv[2] || 'xiaoyu';
const limit = Number(process.env.ECHO_ANALYZE_LIMIT || process.argv[3] || 10);
const inputsDir = path.join(root, '.claude', 'skills', 'echo', 'echoes', slug, 'data', 'voice_inputs');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}

function classify(item) {
  const reasons = [];
  const meta = item.clientMeta || {};
  const noSpeechProb = Number(item.noSpeechProb || 0);
  const avgLogprob = Number(item.avgLogprob || 0);
  const peakRms = Number(meta.peakRms || 0);
  const startThreshold = Number(meta.startThreshold || 0);
  const speechMs = Number(meta.speechMs || 0);
  const bytes = Number(item.bytes || 0);

  if (!item.accepted) {
    if (item.rejectReason === 'invalid_transcript') reasons.push('ASR hallucination or non-user transcript');
    if (item.rejectReason === 'likely_silent') reasons.push('input likely silent');
    if (item.rejectReason === 'low_confidence') reasons.push('ASR low confidence');
    if (item.rejectReason === 'asr_error') reasons.push('ASR worker error');
  }
  if (meta.source === 'call-app') {
    if (speechMs > 0 && speechMs < 550) reasons.push('speech window too short; VAD may cut early');
    if (startThreshold > 0 && peakRms > 0 && peakRms < startThreshold * 1.35) reasons.push('voice peak close to VAD threshold; mic volume/noise gate issue');
    if (meta.selectedChunks !== undefined && Number(meta.selectedChunks) <= 2) reasons.push('too few audio chunks selected');
    if (Number(meta.preRollMs || 0) < 500) reasons.push('pre-roll too short');
  } else if (meta.source === 'regression') {
    reasons.push('regression fixture; not a live microphone sample');
  } else {
    reasons.push('no call-app clientMeta; cannot judge VAD path');
  }
  if (bytes > 0 && bytes < 5000) reasons.push('audio file too small');
  if (noSpeechProb > 0.8) reasons.push('Whisper no-speech probability high');
  if (avgLogprob && avgLogprob < -1.2) reasons.push('Whisper confidence weak');
  if (!reasons.length) reasons.push('looks acceptable');
  return reasons;
}

function main() {
  if (!fs.existsSync(inputsDir)) {
    console.error(JSON.stringify({ ok: false, error: `voice input directory not found: ${inputsDir}` }, null, 2));
    process.exit(1);
  }
  const files = fs.readdirSync(inputsDir)
    .filter(name => /^u_\d+\.(wav|webm|ogg|m4a|mp3)$/i.test(name))
    .map(name => {
      const filePath = path.join(inputsDir, name);
      const stat = fs.statSync(filePath);
      const meta = readJson(filePath + '.json') || {};
      return { file: name, filePath, bytes: stat.size, mtimeMs: stat.mtimeMs, ...meta };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, Math.max(1, Math.min(50, limit)));

  const items = files.map(item => ({
    file: item.file,
    accepted: !!item.accepted,
    rejectReason: item.rejectReason || null,
    text: item.text || '',
    bytes: item.bytes,
    asrMs: item.asrMs,
    noSpeechProb: item.noSpeechProb,
    avgLogprob: item.avgLogprob,
    clientMeta: item.clientMeta || null,
    diagnosis: classify(item),
  }));

  const summary = {
    total: items.length,
    accepted: items.filter(item => item.accepted).length,
    rejected: items.filter(item => !item.accepted).length,
    hasClientMeta: items.filter(item => item.clientMeta).length,
  };

  console.log(JSON.stringify({ ok: true, slug, inputsDir, summary, items }, null, 2));
}

main();
