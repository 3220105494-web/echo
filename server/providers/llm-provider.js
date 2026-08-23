const https = require('https');

function createLlmProvider({ env = process.env, defaultProvider = 'deepseek', fallback = () => '' } = {}) {
  const config = {
    deepseek: {
      apiKey: env.DEEPSEEK_API_KEY || '',
      model: env.DEEPSEEK_MODEL || 'deepseek-chat',
      url: env.DEEPSEEK_CHAT_COMPLETIONS_URL || 'https://api.deepseek.com/chat/completions',
    },
    doubao: {
      apiKey: env.DOUBAO_API_KEY || env.VOLCENGINE_API_KEY || env.ARK_API_KEY || '',
      model: env.DOUBAO_MODEL || env.ARK_MODEL || '',
      chatUrl: env.DOUBAO_CHAT_COMPLETIONS_URL || 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
      responsesUrl: env.DOUBAO_RESPONSES_URL || 'https://ark.cn-beijing.volces.com/api/v3/responses',
      mode: String(env.DOUBAO_API_MODE || 'responses').trim().toLowerCase(),
    },
  };

  const normalizeProvider = value => {
    const provider = String(value || defaultProvider).trim().toLowerCase();
    return provider === 'doubao' || provider === 'volcengine' ? 'doubao' : 'deepseek';
  };

  function status(providerName = defaultProvider) {
    const provider = normalizeProvider(providerName);
    if (provider === 'doubao') {
      const missing = [];
      if (!config.doubao.apiKey) missing.push('DOUBAO_API_KEY or VOLCENGINE_API_KEY');
      if (!config.doubao.model) missing.push('DOUBAO_MODEL or ARK_MODEL');
      return {
        provider: String(providerName || defaultProvider).trim().toLowerCase(),
        active: String(providerName || defaultProvider).trim().toLowerCase(),
        ready: missing.length === 0,
        model: config.doubao.model || null,
        mode: config.doubao.mode,
        missing,
      };
    }
    return {
      provider: 'deepseek',
      active: 'deepseek',
      ready: Boolean(config.deepseek.apiKey),
      model: config.deepseek.model,
      mode: 'chat_completions',
      missing: config.deepseek.apiKey ? [] : ['DEEPSEEK_API_KEY'],
    };
  }

  function post(endpointUrl, headers, body) {
    return new Promise((resolve, reject) => {
      const endpoint = new URL(endpointUrl);
      const req = https.request({
        hostname: endpoint.hostname,
        path: endpoint.pathname + endpoint.search,
        method: 'POST',
        timeout: 60000,
        headers,
      }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.error) {
              reject(new Error(parsed.error.message || 'API error'));
              return;
            }
            let reply = parsed.output_text || parsed.choices?.[0]?.message?.content || '';
            if (!reply && Array.isArray(parsed.output)) {
              reply = parsed.output
                .flatMap(item => Array.isArray(item.content) ? item.content : [])
                .map(part => part.text || part.output_text || '')
                .filter(Boolean)
                .join('\n')
                .trim();
            }
            reply = String(reply).replace(/^["']|["']$/g, '').replace(/[（(][^）)]*[）)]/g, '').trim();
            resolve(reply || fallback());
          } catch (error) {
            reject(error);
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('API timeout'));
      });
      req.write(body);
      req.end();
    });
  }

  function call(messages, temperature = 0.85, maxTokens = 300, providerOverride = null) {
    const provider = normalizeProvider(providerOverride || defaultProvider);
    if (provider === 'doubao') {
      const current = status('doubao');
      if (!current.ready) return Promise.reject(new Error(`Doubao provider missing ${current.missing.join(' and ')}`));
      if (config.doubao.mode === 'responses' || config.doubao.mode === 'response') {
        return post(config.doubao.responsesUrl, {
          'Content-Type': 'application/json; charset=utf-8',
          Authorization: `Bearer ${config.doubao.apiKey}`,
        }, JSON.stringify({
          model: config.doubao.model,
          input: messages.map(message => ({
            role: message.role === 'assistant' ? 'assistant' : message.role === 'system' ? 'system' : 'user',
            content: [{ type: 'input_text', text: String(message.content || '') }],
          })),
          temperature,
          max_output_tokens: maxTokens,
        }));
      }
      return post(config.doubao.chatUrl, {
        'Content-Type': 'application/json; charset=utf-8',
        Authorization: `Bearer ${config.doubao.apiKey}`,
      }, JSON.stringify({ model: config.doubao.model, max_tokens: maxTokens, temperature, messages }));
    }

    return post(config.deepseek.url, {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: `Bearer ${config.deepseek.apiKey}`,
    }, JSON.stringify({ model: config.deepseek.model, max_tokens: maxTokens, temperature, messages }));
  }

  return { call, status };
}

module.exports = { createLlmProvider };
