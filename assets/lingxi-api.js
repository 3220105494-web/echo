(function attachLingxiApi(global) {
  class LingxiApiError extends Error {
    constructor(message, options = {}) {
      super(message);
      this.name = 'LingxiApiError';
      this.status = options.status || 0;
      this.code = options.code || 'REQUEST_FAILED';
      this.details = options.details || null;
    }
  }

  async function request(path, options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const externalSignal = options.signal;
    const abortFromExternal = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', abortFromExternal, { once: true });
    }
    const headers = { ...(options.headers || {}) };
    let body = options.body;
    if (body && typeof body === 'object' && !(body instanceof Blob) && !(body instanceof FormData)) {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      body = JSON.stringify(body);
    }

    try {
      const response = await fetch(path, {
        ...options,
        headers,
        body,
        signal: controller.signal,
      });
      const type = response.headers.get('content-type') || '';
      const payload = type.includes('application/json')
        ? await response.json()
        : await response.text();
      if (!response.ok) {
        const message = payload?.error || payload?.message || `请求失败（${response.status}）`;
        throw new LingxiApiError(message, { status: response.status, details: payload });
      }
      return payload;
    } catch (error) {
      if (error instanceof LingxiApiError) throw error;
      if (error?.name === 'AbortError') {
        if (externalSignal?.aborted) {
          throw new LingxiApiError('请求已被新消息取消', { code: 'ABORTED' });
        }
        throw new LingxiApiError('连接超时，请稍后再试', { code: 'TIMEOUT' });
      }
      throw new LingxiApiError('暂时连接不上灵犀', { code: 'OFFLINE', details: error?.message });
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', abortFromExternal);
    }
  }

  global.LingxiApi = Object.freeze({
    request,
    health: () => request('/api/health', { timeoutMs: 4000 }),
    characters: () => request('/api/characters?t=' + Date.now()),
    messages: (slug, limit = 120) => request(`/api/characters/${encodeURIComponent(slug)}/messages?limit=${limit}&offset=0`),
    saveMessages: (slug, messages) => request(`/api/characters/${encodeURIComponent(slug)}/messages`, {
      method: 'POST',
      body: { messages },
    }),
    appendMessages: (slug, messages) => request(`/api/characters/${encodeURIComponent(slug)}/messages/append`, {
      method: 'POST',
      body: { messages },
    }),
    chat: (slug, payload, options = {}) => request(`/api/characters/${encodeURIComponent(slug)}/chat`, {
      method: 'POST',
      body: payload,
      timeoutMs: 70000,
      signal: options.signal,
    }),
    acknowledgeDelivery: (slug, payload) => request(`/api/characters/${encodeURIComponent(slug)}/chat/delivery-ack`, {
      method: 'POST',
      body: payload,
      timeoutMs: 10000,
    }),
    memory: slug => request(`/api/characters/${encodeURIComponent(slug)}/memory`),
    status: slug => request(`/api/characters/${encodeURIComponent(slug)}/status`, { timeoutMs: 8000 }),
    settings: slug => request(`/api/characters/${encodeURIComponent(slug)}/settings?t=${Date.now()}`),
    saveSettings: (slug, payload) => request(`/api/characters/${encodeURIComponent(slug)}/settings`, {
      method: 'POST',
      body: payload,
    }),
    LingxiApiError,
  });
})(window);
