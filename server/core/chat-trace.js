const fs = require('fs');
const path = require('path');

function createChatTrace({ filePath, logger = console, fsImpl = fs } = {}) {
  if (!filePath) throw new Error('chat trace filePath is required');

  function append(entry) {
    try {
      fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
      fsImpl.appendFileSync(filePath, `${JSON.stringify({
        at: new Date().toISOString(),
        ...entry,
      })}\n`, 'utf-8');
      return true;
    } catch (error) {
      logger.warn?.('[聊天追踪] 写入失败:', error.message);
      return false;
    }
  }

  return { append, filePath };
}

module.exports = { createChatTrace };
