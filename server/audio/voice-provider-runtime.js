/*
 * Provider registry and session lifecycle adapted from Project AIRI 0.11.3
 * TTS adapters and StageTtsSession. Copyright Moeru AI Project AIRI Team.
 * MIT License. Lingxi keeps local worker transport behind provider.send().
 */

function createVoiceProviderRuntime({ providers = [], timeoutMs = 70000, now = Date.now } = {}) {
  const registry = new Map();
  const states = new Map();
  const active = new Map();
  const warmed = new Set();
  let closed = false;

  function register(provider) {
    if (!provider?.id || typeof provider.send !== 'function') {
      throw new Error('voice provider requires stable id and send');
    }
    const id = String(provider.id);
    registry.set(id, provider);
    states.set(id, {
      status: 'idle',
      successes: 0,
      failures: 0,
      lastError: null,
      lastLatencyMs: null,
    });
  }

  for (const provider of providers) register(provider);

  async function warmup(id, provider, state) {
    if (warmed.has(id) || typeof provider.warmup !== 'function') return;
    state.status = 'warming';
    await provider.warmup();
    warmed.add(id);
  }

  function runWithTimeout(promise, attemptController, requestSignal, duration, providerId) {
    let timer;
    let onRequestAbort;
    return Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          attemptController.abort(`voice provider timeout: ${providerId}`);
          reject(new Error(`voice provider timeout: ${providerId}`));
        }, duration);
      }),
      new Promise((resolve, reject) => {
        onRequestAbort = () => {
          attemptController.abort(requestSignal.reason || 'voice request cancelled');
          reject(new Error(String(requestSignal.reason || 'voice request cancelled')));
        };
        if (requestSignal.aborted) onRequestAbort();
        else requestSignal.addEventListener('abort', onRequestAbort, { once: true });
      }),
    ]).finally(() => {
      clearTimeout(timer);
      requestSignal.removeEventListener('abort', onRequestAbort);
    });
  }

  async function synthesize(input = {}) {
    if (closed) throw new Error('voice provider runtime is closed');
    const requestId = String(input.requestId || `voice-${now()}`);
    const providerIds = [...new Set((input.providerIds || []).map(String))];
    if (!providerIds.length) throw new Error('voice synthesis requires providerIds');
    const controller = new AbortController();
    const attempts = [];
    active.set(requestId, controller);

    try {
      for (const providerId of providerIds) {
        if (controller.signal.aborted) throw new Error(String(controller.signal.reason || 'voice request cancelled'));
        const provider = registry.get(providerId);
        if (!provider) {
          attempts.push({ providerId, status: 'missing', error: 'provider not registered' });
          continue;
        }
        const state = states.get(providerId);
        const startedAt = now();
        try {
          await warmup(providerId, provider, state);
          state.status = 'running';
          const attemptController = new AbortController();
          const result = await runWithTimeout(
            Promise.resolve(provider.send({ ...input, requestId }, { signal: attemptController.signal })),
            attemptController,
            controller.signal,
            Number(input.timeoutMs || timeoutMs),
            providerId,
          );
          let validation = null;
          if (typeof input.validateResult === 'function') {
            validation = await input.validateResult({
              providerId,
              result,
              requestId,
              signal: controller.signal,
            });
            if (!validation || validation.accepted !== true) {
              state.status = 'degraded';
              state.failures += 1;
              state.lastError = `voice output rejected: ${validation?.reason || 'quality_gate'}`;
              state.lastLatencyMs = Math.max(0, now() - startedAt);
              attempts.push({
                providerId,
                status: 'rejected',
                error: state.lastError,
                latencyMs: state.lastLatencyMs,
                validation: validation || { accepted: false, reason: 'quality_gate' },
              });
              continue;
            }
          }
          state.status = 'ready';
          state.successes += 1;
          state.lastError = null;
          state.lastLatencyMs = Math.max(0, now() - startedAt);
          attempts.push({ providerId, status: 'succeeded', latencyMs: state.lastLatencyMs, validation });
          return { ...result, requestId, providerId, attempts, validation };
        } catch (error) {
          state.status = 'degraded';
          state.failures += 1;
          state.lastError = String(error.message || error);
          state.lastLatencyMs = Math.max(0, now() - startedAt);
          attempts.push({
            providerId,
            status: 'failed',
            error: state.lastError,
            latencyMs: state.lastLatencyMs,
          });
          if (controller.signal.aborted) break;
        }
      }
      const error = new Error(`all voice providers failed: ${attempts.map(item => item.providerId).join(', ')}`);
      error.attempts = attempts;
      throw error;
    } finally {
      active.delete(requestId);
    }
  }

  function cancel(requestId, reason = 'voice request cancelled') {
    const controller = active.get(String(requestId));
    if (!controller) return false;
    controller.abort(reason);
    return true;
  }

  function snapshot() {
    return {
      closed,
      activeRequests: active.size,
      providers: Object.fromEntries(Array.from(states, ([id, state]) => [id, { ...state }])),
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const controller of active.values()) controller.abort('voice provider runtime closed');
    await Promise.all(Array.from(registry.values()).map(async provider => {
      if (typeof provider.dispose === 'function') await provider.dispose();
    }));
    active.clear();
  }

  return { register, synthesize, cancel, snapshot, close };
}

module.exports = { createVoiceProviderRuntime };
