'use strict';

const fs = require('fs');

function countSpokenUnits(text) {
  const value = String(text || '');
  const cjk = (value.match(/[\u3400-\u9fff]/g) || []).length;
  const latinWords = value
    .replace(/[\u3400-\u9fff]/g, ' ')
    .split(/\s+/)
    .filter(word => /[a-z0-9]/i.test(word)).length;
  return cjk + latinWords;
}

function readWavInfo(filePath) {
  const buffer = fs.readFileSync(filePath);
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('invalid_wav');
  }
  let offset = 12;
  let format = null;
  let dataBytes = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === 'fmt ' && size >= 16 && start + size <= buffer.length) {
      format = {
        audioFormat: buffer.readUInt16LE(start),
        channels: buffer.readUInt16LE(start + 2),
        sampleRate: buffer.readUInt32LE(start + 4),
        byteRate: buffer.readUInt32LE(start + 8),
        bitsPerSample: buffer.readUInt16LE(start + 14),
      };
    }
    if (id === 'data') dataBytes += Math.min(size, Math.max(0, buffer.length - start));
    offset = start + size + (size % 2);
  }
  if (!format || !format.byteRate || !dataBytes) throw new Error('wav_missing_format_or_data');
  return {
    ...format,
    dataBytes,
    durationSeconds: dataBytes / format.byteRate,
    fileBytes: buffer.length,
  };
}

function evaluateVoiceDuration({ text, durationSeconds, targetSyllablesPerSecond }) {
  const units = countSpokenUnits(text);
  const rate = Number.isFinite(Number(targetSyllablesPerSecond))
    ? Number(targetSyllablesPerSecond)
    : 3.66;
  const expectedSpeechSeconds = units / Math.max(2.5, Math.min(4.8, rate));
  let minimumSeconds;
  let maximumSeconds;
  if (units <= 6) {
    minimumSeconds = Math.max(0.28, expectedSpeechSeconds * 0.38);
    maximumSeconds = expectedSpeechSeconds * 2.8 + 0.8;
  } else if (units <= 20) {
    minimumSeconds = Math.max(0.7, expectedSpeechSeconds * 0.48);
    maximumSeconds = expectedSpeechSeconds * 1.85 + 0.9;
  } else {
    minimumSeconds = Math.max(1.5, expectedSpeechSeconds * 0.5);
    maximumSeconds = expectedSpeechSeconds * 1.75 + 1.4;
  }
  const actual = Number(durationSeconds || 0);
  const accepted = actual >= minimumSeconds && actual <= maximumSeconds && actual <= 45;
  return {
    accepted,
    reason: accepted ? null : 'implausible_duration',
    spokenUnits: units,
    targetSyllablesPerSecond: Number(rate.toFixed(4)),
    expectedSpeechSeconds: Number(expectedSpeechSeconds.toFixed(3)),
    durationSeconds: Number(actual.toFixed(3)),
    minimumSeconds: Number(minimumSeconds.toFixed(3)),
    maximumSeconds: Number(maximumSeconds.toFixed(3)),
  };
}

module.exports = {
  countSpokenUnits,
  evaluateVoiceDuration,
  readWavInfo,
};
