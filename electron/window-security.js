const path = require('path');
const { pathToFileURL } = require('url');

function normalizeOrigin(value) {
  try { return new URL(value).origin; } catch (error) { return '';
  }
}

function isAllowedWindowUrl(candidate, { appUrl, localFiles = [] } = {}) {
  try {
    const url = new URL(candidate);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return url.origin === normalizeOrigin(appUrl);
    }
    if (url.protocol === 'file:') {
      return localFiles.some(file => pathToFileURL(path.resolve(file)).href === url.href);
    }
  } catch (error) {}
  return false;
}

function attachWindowSecurity(window, options) {
  if (!window?.webContents) return;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedWindowUrl(targetUrl, options)) event.preventDefault();
  });
}

function createTrustedSenderAssertion(options) {
  return (event, channel = 'unknown') => {
    const candidate = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
    if (isAllowedWindowUrl(candidate, options)) return true;
    const error = new Error(`IPC_UNTRUSTED_SENDER ${channel}`);
    error.code = 'IPC_UNTRUSTED_SENDER';
    throw error;
  };
}

module.exports = { isAllowedWindowUrl, attachWindowSecurity, createTrustedSenderAssertion };
