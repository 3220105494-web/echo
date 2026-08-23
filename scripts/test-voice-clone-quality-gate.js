const assert = require('assert');

const {
  evaluateVoiceTextConsistency,
  normalizeVoiceText,
} = require('../server/services/voice-text-consistency');
const { createVoiceProviderRuntime } = require('../server/audio/voice-provider-runtime');

async function run() {
  assert.equal(normalizeVoiceText('馄饨和小菜。'), '馄饨和小菜');

  const exact = evaluateVoiceTextConsistency('馄饨和小菜', '馄饨和小菜');
  assert.equal(exact.accepted, true);
  assert.equal(exact.similarity, 1);

  const near = evaluateVoiceTextConsistency('馄饨和小菜', '馄饭和小菜');
  assert.equal(near.accepted, true, '单字 ASR 误识别不应误杀可懂的短语音');
  assert(near.similarity >= 0.8);

  const homophone = evaluateVoiceTextConsistency('馄饨和小菜', '混沌和小菜');
  assert.equal(homophone.accepted, true, 'ASR 写成同音字时应按读音复核');
  assert(homophone.phoneticSimilarity >= 0.8);

  const hallucinated = evaluateVoiceTextConsistency(
    '馄饨和小菜',
    '请不吝点赞订阅转发打赏支持明镜与点点栏目',
  );
  assert.equal(hallucinated.accepted, false, '无关内容必须被拦截');
  assert.equal(hallucinated.reason, 'semantic_mismatch');

  let validationCalls = 0;
  const runtime = createVoiceProviderRuntime({
    providers: [
      {
        id: 'cosyvoice',
        send: async () => ({ outputPath: 'cosy.wav', mimeType: 'audio/wav' }),
      },
      {
        id: 'qwen',
        send: async () => ({ outputPath: 'qwen.wav', mimeType: 'audio/wav' }),
      },
    ],
  });

  const result = await runtime.synthesize({
    requestId: 'quality-fallback',
    providerIds: ['cosyvoice', 'qwen'],
    text: '馄饨和小菜',
    validateResult: async ({ providerId }) => {
      validationCalls += 1;
      return providerId === 'qwen'
        ? { accepted: true, similarity: 0.833, transcript: '馄饭和小菜' }
        : { accepted: false, similarity: 0, transcript: '无关内容', reason: 'semantic_mismatch' };
    },
  });

  assert.equal(result.providerId, 'qwen');
  assert.equal(validationCalls, 2);
  assert.equal(result.validation.accepted, true);
  assert.deepEqual(result.attempts.map(item => [item.providerId, item.status]), [
    ['cosyvoice', 'rejected'],
    ['qwen', 'succeeded'],
  ]);
  assert.equal(result.attempts[0].validation.reason, 'semantic_mismatch');
  await runtime.close();

  console.log('voice clone quality gate: PASS');
}

run().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
