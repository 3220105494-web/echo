const assert = require('assert');

const { createVoiceProviderRuntime } = require('../server/audio/voice-provider-runtime');

async function run() {
  let receivedByQwen;
  let cosyWarmups = 0;
  const runtime = createVoiceProviderRuntime({
    providers: [
      {
        id: 'cosyvoice',
        warmup: async () => { cosyWarmups += 1; },
        send: async () => { throw new Error('cosyvoice unavailable'); },
      },
      {
        id: 'qwen',
        send: async input => {
          receivedByQwen = input;
          return { outputPath: 'qwen.wav', mimeType: 'audio/wav' };
        },
      },
    ],
    timeoutMs: 1000,
  });

  const result = await runtime.synthesize({
    requestId: 'voice-1',
    providerIds: ['cosyvoice', 'qwen'],
    slug: 'guabao',
    text: '刚下班回来，瘫着呢',
    mood: 'tired',
    intensity: 0.72,
    warmth: 0.8,
  });

  assert.equal(result.providerId, 'qwen');
  assert.equal(result.outputPath, 'qwen.wav');
  assert.deepEqual(result.attempts.map(item => [item.providerId, item.status]), [
    ['cosyvoice', 'failed'],
    ['qwen', 'succeeded'],
  ]);
  assert.equal(receivedByQwen.mood, 'tired');
  assert.equal(receivedByQwen.intensity, 0.72);
  assert.equal(receivedByQwen.warmth, 0.8);
  assert.equal(cosyWarmups, 1);

  const snapshot = runtime.snapshot();
  assert.equal(snapshot.activeRequests, 0);
  assert.equal(snapshot.providers.cosyvoice.status, 'degraded');
  assert.equal(snapshot.providers.qwen.status, 'ready');
  assert.equal(snapshot.providers.qwen.successes, 1);

  await runtime.close();
  assert.equal(runtime.snapshot().closed, true);

  const timeoutFallback = createVoiceProviderRuntime({
    providers: [
      {
        id: 'cosyvoice',
        send: (input, { signal }) => new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cosyvoice attempt aborted')), { once: true });
        }),
      },
      {
        id: 'qwen',
        send: async () => ({ outputPath: 'timeout-fallback.wav', mimeType: 'audio/wav' }),
      },
    ],
    timeoutMs: 20,
  });
  const timeoutResult = await timeoutFallback.synthesize({
    requestId: 'voice-timeout',
    providerIds: ['cosyvoice', 'qwen'],
    text: '超时后继续',
  });
  assert.equal(timeoutResult.providerId, 'qwen', '单个 Provider 超时后应继续尝试后备 Provider');
  assert.deepEqual(timeoutResult.attempts.map(item => item.status), ['failed', 'succeeded']);
  await timeoutFallback.close();

  console.log('v0.6 voice provider runtime: PASS');
}

run().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
