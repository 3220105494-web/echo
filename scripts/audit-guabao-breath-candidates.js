const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CANDIDATE_DIR = path.join(
  ROOT, '.claude', 'skills', 'echo', 'echoes', 'guabao', 'data', 'voice_model', 'breaths', 'candidates-v2',
);
const BASE_URL = process.env.ECHO_TEST_BASE_URL || 'http://127.0.0.1:3466';

async function main() {
  const manifestPath = path.join(CANDIDATE_DIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const results = [];
  for (const item of manifest.items || []) {
    const audio = fs.readFileSync(path.join(CANDIDATE_DIR, item.file));
    const response = await fetch(`${BASE_URL}/api/characters/guabao/asr-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audio: `data:audio/wav;base64,${audio.toString('base64')}`,
        mimeType: 'audio/wav',
        diagnosticOnly: true,
        clientMeta: { kind: 'breath_candidate_audit', file: item.file },
      }),
    });
    const result = await response.json();
    results.push({
      file: item.file,
      httpStatus: response.status,
      acceptedAsSpeech: Boolean(result.accepted),
      transcript: result.text || '',
      rejectReason: result.rejectReason || null,
      noSpeechProb: result.noSpeechProb,
      avgLogprob: result.avgLogprob,
    });
  }
  const summary = {
    version: 1,
    checkedAt: new Date().toISOString(),
    candidateCount: results.length,
    cleanBreathCandidates: results.filter(item => !item.acceptedAsSpeech).length,
    speechSuspects: results.filter(item => item.acceptedAsSpeech).map(item => item.file),
    results,
  };
  fs.writeFileSync(path.join(CANDIDATE_DIR, 'asr-audit.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
