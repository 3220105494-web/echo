(function attachNaturalConversationFlow(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LingxiConversationFlow = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function createModule() {
  'use strict';

  function boundedRandom(random, minimum, maximum) {
    const ratio = Math.max(0, Math.min(1, Number(random()) || 0));
    return Math.round(minimum + ratio * (maximum - minimum));
  }

  function inputQuietWindow(text, random) {
    const value = String(text || '').trim();
    if (/等下|等等|我还没说完|先别回|我跟你说|还有(?:呢|啊|，|,|$)/.test(value)) return 6000;
    if (/[，,、：:]$/.test(value) || /(?:因为|但是|可是|然后|所以|如果|而且|就是|我觉得|等我)$/.test(value)) {
      return boundedRandom(random, 3000, 6000);
    }
    return boundedRandom(random, 1200, 2400);
  }

  function createController(options) {
    const settings = options || {};
    const now = settings.now || Date.now;
    const random = settings.random || Math.random;
    const setTimer = settings.setTimer || setTimeout;
    const clearTimer = settings.clearTimer || clearTimeout;
    const onBatchReady = settings.onBatchReady || function noop() {};
    const onInterrupt = settings.onInterrupt || function noop() {};
    const pending = [];
    const seenIds = new Set();
    let revision = 0;
    let batchTimer = null;
    let request = null;
    let delivery = null;

    function clearBatchTimer() {
      if (batchTimer !== null) clearTimer(batchTimer);
      batchTimer = null;
    }

    function cancelDelivery(reason) {
      if (!delivery) return;
      delivery.cancelled = true;
      if (delivery.timer !== null) clearTimer(delivery.timer);
      delivery.timer = null;
      delivery = null;
      onInterrupt({ reason: reason || 'cancelled', revision });
    }

    function cancelRequest(reason) {
      if (!request) return;
      const previous = request;
      request = null;
      if (typeof previous.cancel === 'function') previous.cancel();
      onInterrupt({ reason: reason || 'request_cancelled', revision });
    }

    function scheduleBatch(delayMs) {
      clearBatchTimer();
      const scheduledRevision = revision;
      batchTimer = setTimer(function dispatchBatch() {
        batchTimer = null;
        if (scheduledRevision !== revision || !pending.length) return;
        onBatchReady(snapshot());
      }, Math.max(0, delayMs));
    }

    function receive(message) {
      const text = String(message && (message.content || message.text) || '').trim();
      const id = String(message && message.id || 'local-' + now() + '-' + (revision + 1));
      if (!text || seenIds.has(id)) return { accepted: false, revision };
      seenIds.add(id);
      pending.push(Object.assign({}, message, { id, content: text, text }));
      revision += 1;
      cancelRequest('new_input');
      cancelDelivery('new_input');
      const waitMs = inputQuietWindow(text, random);
      scheduleBatch(waitMs);
      return { accepted: true, revision, waitMs };
    }

    function snapshot() {
      return {
        revision,
        messages: pending.map(function copy(message) { return Object.assign({}, message); }),
      };
    }

    function acknowledge(ids) {
      const accepted = new Set((ids || []).map(String));
      let removed = 0;
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        if (accepted.has(String(pending[index].id))) {
          pending.splice(index, 1);
          removed += 1;
        }
      }
      return removed;
    }

    function markRequest(requestRevision, cancel) {
      cancelRequest('superseded_request');
      if (Number(requestRevision) !== revision) return false;
      request = { revision: Number(requestRevision), cancel };
      return true;
    }

    function clearRequest(requestRevision) {
      if (request && request.revision === Number(requestRevision)) request = null;
    }

    function isCurrent(candidateRevision) {
      return Number(candidateRevision) === revision;
    }

    function startDelivery(config) {
      const planRevision = Number(config && config.revision);
      const bubbles = Array.isArray(config && config.bubbles) ? config.bubbles.slice(0, 12) : [];
      const deliver = config && config.deliver;
      const done = config && config.done;
      cancelDelivery('replaced_plan');
      if (planRevision !== revision || !bubbles.length || typeof deliver !== 'function') return false;
      const state = { revision: planRevision, bubbles, index: 0, timer: null, cancelled: false };
      delivery = state;

      function scheduleNext() {
        if (state.cancelled || state.revision !== revision) return;
        if (state.index >= state.bubbles.length) {
          delivery = null;
          if (typeof done === 'function') done();
          return;
        }
        const bubble = state.bubbles[state.index];
        state.timer = setTimer(async function deliverBubble() {
          state.timer = null;
          if (state.cancelled || state.revision !== revision) return;
          const index = state.index;
          state.index += 1;
          await deliver(bubble, index, state.bubbles.length);
          scheduleNext();
        }, Math.max(0, Number(bubble.delayMs) || 0));
      }

      scheduleNext();
      return true;
    }

    function retry(delayMs) {
      if (!pending.length) return false;
      scheduleBatch(Number(delayMs) || 1800);
      return true;
    }

    function reset() {
      clearBatchTimer();
      cancelRequest('reset');
      cancelDelivery('reset');
      pending.splice(0, pending.length);
      seenIds.clear();
      revision += 1;
    }

    return {
      acknowledge,
      cancelDelivery,
      clearRequest,
      isCurrent,
      markRequest,
      receive,
      reset,
      retry,
      snapshot,
      startDelivery,
    };
  }

  return { createController, inputQuietWindow };
});
