#!/usr/bin/env node
const http = require('http');

const baseUrl = process.env.ECHO_TEST_BASE_URL || 'http://localhost:3466';
const slug = process.env.ECHO_TEST_SLUG || process.argv[2] || 'xiaoyu';
const strict = process.argv.includes('--strict');

function requestJson(url) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({
      method: 'GET',
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      timeout: 10000,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body) });
        } catch (err) {
          reject(new Error(`Non-JSON response ${res.statusCode}: ${body.slice(0, 160)}`));
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`Request timeout: ${url}`));
    });
    req.on('error', reject);
    req.end();
  });
}

function uniq(values) {
  return [...new Set(values.filter(Boolean))];
}

function summarizeLiveMic(items) {
  const liveItems = items.filter(item => item.clientMeta && item.clientMeta.source === 'call-app');
  const accepted = liveItems.filter(item => item.accepted);
  const rejected = liveItems.filter(item => !item.accepted);
  const diagnoses = uniq(liveItems.flatMap(item => item.diagnosis || []));
  return {
    total: liveItems.length,
    accepted: accepted.length,
    rejected: rejected.length,
    diagnoses,
    latest: liveItems[0] || null,
  };
}

function buildReport(providersPayload, manifestPayload, analysisPayload) {
  const providers = providersPayload.providers || {};
  const speechMode = providers.mode?.value || process.env.SPEECH_STACK_MODE || 'local_first';
  const localFirst = providers.mode?.localFirst !== undefined
    ? !!providers.mode.localFirst
    : speechMode === 'local_first';
  const phrases = manifestPayload.phrases || [];
  const readyPhrases = phrases.filter(item => item.exists && item.url);
  const analysisItems = analysisPayload.items || [];
  const liveMic = summarizeLiveMic(analysisItems);

  const missing = {
    volcengineAsr: providers.volcengineAsr?.missing || [],
    volcengineTts: providers.volcengineTts?.missing || [],
  };

  const blockers = [];
  const warnings = [];
  const nextActions = [];

  if (!providers.asr?.ready) blockers.push('ASR provider is not ready');
  if (!providers.llm?.ready) blockers.push('chat LLM provider is not ready');
  if (!providers.voiceLlm?.ready) blockers.push('voice LLM provider is not ready');
  if (!providers.tts?.ready) blockers.push('TTS provider is not ready');
  if (readyPhrases.length < 4) blockers.push('voice cache has fewer than 4 ready phrases');

  if (!localFirst) {
    if (!providers.volcengineAsr?.configured) {
      warnings.push('Volcengine realtime ASR is not configured');
      if (missing.volcengineAsr.length) nextActions.push(`Add ${missing.volcengineAsr.join(', ')}`);
    } else if (!providers.volcengineAsr?.implemented) {
      warnings.push('Volcengine realtime ASR is configured but not yet implemented in this app');
      nextActions.push('Implement Volcengine ASR WebSocket binary protocol adapter');
    }
    if (!providers.volcengineTts?.configured) {
      warnings.push('Volcengine TTS is not configured');
      if (missing.volcengineTts.length) nextActions.push(`Add ${missing.volcengineTts.join(', ')}`);
    } else if (!providers.volcengineTts?.implemented) {
      warnings.push('Volcengine TTS is configured but not yet implemented in this app');
      nextActions.push('Implement Volcengine TTS V3 HTTP/WebSocket adapter');
    }
  }
  if (liveMic.total === 0) {
    warnings.push('No recent real call-app microphone samples were found');
    nextActions.push('Open /call, speak one short sentence, then rerun this report');
  } else if (liveMic.rejected > liveMic.accepted) {
    warnings.push('Recent live microphone samples are mostly rejected');
    nextActions.push('Inspect the latest voice-input URL and adjust mic gain/VAD threshold or switch to realtime ASR');
  }

  const demoReady = blockers.length === 0;
  const volcengineReady = !!providers.volcengineAsr?.configured && !!providers.volcengineTts?.configured;
  const grade = !demoReady
    ? 'not_ready'
    : localFirst
      ? 'local_first_ready'
    : volcengineReady
      ? 'realtime_api_ready'
      : 'demo_ready_api_pending';

  return {
    ok: demoReady && (!strict || volcengineReady),
    grade,
    strict,
    baseUrl,
    slug,
    providers: {
      mode: speechMode,
      asr: providers.asr?.provider,
      llm: providers.llm?.provider,
      voiceLlm: providers.voiceLlm?.provider,
      tts: providers.tts?.provider,
      volcengineAsrConfigured: !!providers.volcengineAsr?.configured,
      volcengineTtsConfigured: !!providers.volcengineTts?.configured,
    },
    optionalUpgrades: localFirst ? {
      volcengineAsrConfigured: !!providers.volcengineAsr?.configured,
      volcengineTtsConfigured: !!providers.volcengineTts?.configured,
      missingVolcengineTts: missing.volcengineTts,
    } : undefined,
    voiceCache: {
      ready: readyPhrases.length,
      total: phrases.length,
    },
    recentVoiceInputs: {
      total: analysisPayload.summary?.total || analysisItems.length,
      accepted: analysisPayload.summary?.accepted || 0,
      rejected: analysisPayload.summary?.rejected || 0,
      liveMic,
    },
    missing,
    blockers,
    warnings,
    nextActions: uniq(nextActions),
  };
}

async function main() {
  const [providers, manifest, analysis] = await Promise.all([
    requestJson(`${baseUrl}/api/speech/providers`),
    requestJson(`${baseUrl}/api/characters/${slug}/voice-cache/manifest`),
    requestJson(`${baseUrl}/api/characters/${slug}/voice-inputs/analysis?limit=20`),
  ]);

  if (providers.status !== 200) throw new Error(`providers status ${providers.status}`);
  if (manifest.status !== 200) throw new Error(`manifest status ${manifest.status}`);
  if (analysis.status !== 200) throw new Error(`analysis status ${analysis.status}`);

  const report = buildReport(providers.data, manifest.data, analysis.data);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
}

main().catch(err => {
  console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
  process.exit(1);
});
