const fs = require('fs');
const path = require('path');

function createCharacterMemoryRepository({ rootDir, fsImpl = fs, logger = console } = {}) {
  if (!rootDir) throw new Error('character repository rootDir is required');
  const importedHistoryCache = new Map();
  const memoryCardsCache = new Map();

  const characterPath = (slug, ...segments) => path.join(rootDir, slug, ...segments);

  function readJson(file, fallback) {
    try {
      return fsImpl.existsSync(file) ? JSON.parse(fsImpl.readFileSync(file, 'utf-8')) : fallback;
    } catch (error) {
      return fallback;
    }
  }

  function writeJson(file, value) {
    fsImpl.mkdirSync(path.dirname(file), { recursive: true });
    fsImpl.writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8');
  }

  function readCachedJson(cache, cacheKey, file, fallback, normalize, label) {
    try {
      if (!fsImpl.existsSync(file)) return fallback;
      const mtimeMs = fsImpl.statSync(file).mtimeMs;
      const cached = cache.get(cacheKey);
      if (cached?.mtimeMs === mtimeMs) return cached.value;
      const value = normalize(readJson(file, fallback));
      cache.set(cacheKey, { mtimeMs, value });
      return value;
    } catch (error) {
      logger.warn?.(`[${label}][${cacheKey}] 读取失败:`, error.message);
      return fallback;
    }
  }

  return {
    rootDir,
    characterPath,
    readText(slug, filename) {
      try {
        const file = characterPath(slug, filename);
        return fsImpl.existsSync(file) ? fsImpl.readFileSync(file, 'utf-8') : '';
      } catch (error) {
        return '';
      }
    },
    readMeta(slug) {
      return readJson(characterPath(slug, 'meta.json'), {});
    },
    writeMeta(slug, meta) {
      writeJson(characterPath(slug, 'meta.json'), meta);
    },
    loadMessages(slug) {
      const value = readJson(characterPath(slug, 'data', 'chat_history.json'), []);
      return Array.isArray(value) ? value : [];
    },
    saveMessages(slug, messages) {
      writeJson(characterPath(slug, 'data', 'chat_history.json'), messages);
    },
    appendMessages(slug, messages) {
      const incoming = Array.isArray(messages) ? messages.filter(Boolean) : [];
      const current = this.loadMessages(slug);
      const ids = new Set(current.map(item => item?.id).filter(Boolean).map(String));
      const additions = [];
      for (const message of incoming) {
        const id = message?.id ? String(message.id) : '';
        if (id && ids.has(id)) continue;
        additions.push(message);
        if (id) ids.add(id);
      }
      if (additions.length) {
        const next = current.concat(additions).sort((left, right) => (
          (Number(left?.timestamp) || 0) - (Number(right?.timestamp) || 0)
        ));
        this.saveMessages(slug, next);
      }
      return { appended: additions.length, total: current.length + additions.length };
    },
    loadImportedHistory(slug) {
      return readCachedJson(
        importedHistoryCache,
        slug,
        characterPath(slug, 'data', 'imported_history.json'),
        [],
        value => Array.isArray(value) ? value : [],
        '记忆检索',
      );
    },
    loadMemoryCards(slug) {
      return readCachedJson(
        memoryCardsCache,
        slug,
        characterPath(slug, 'knowledge', 'chats', 'distilled', 'memory-cards.json'),
        [],
        value => Array.isArray(value?.cards) ? value.cards : [],
        '记忆卡片',
      );
    },
    clearCaches(slug) {
      if (slug) {
        importedHistoryCache.delete(slug);
        memoryCardsCache.delete(slug);
      } else {
        importedHistoryCache.clear();
        memoryCardsCache.clear();
      }
    },
  };
}

module.exports = { createCharacterMemoryRepository };
