function createServerRecoveryController(options = {}) {
  const maxAttempts = options.maxAttempts || 3;
  const windowMs = options.windowMs || 5 * 60 * 1000;
  const baseDelayMs = options.baseDelayMs || 700;
  const maxDelayMs = options.maxDelayMs || 8000;
  const now = options.now || (() => Date.now());
  let attempts = [];

  function prune() {
    const cutoff = now() - windowMs;
    attempts = attempts.filter(timestamp => timestamp >= cutoff);
  }

  function nextAttempt() {
    prune();
    if (attempts.length >= maxAttempts) {
      return { allowed: false, attempts: attempts.length, delayMs: null };
    }
    attempts.push(now());
    const delayMs = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempts.length - 1)));
    return { allowed: true, attempts: attempts.length, delayMs };
  }

  function reset() {
    attempts = [];
  }

  function snapshot() {
    prune();
    return { attempts: attempts.length, maxAttempts, windowMs };
  }

  return { nextAttempt, reset, snapshot };
}

module.exports = { createServerRecoveryController };
