const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const { validateIpcPayload, createValidatedIpcHandler } = require('../electron/ipc-contracts');
const { createSafeLogger } = require('../electron/safe-logger');
const { isAllowedWindowUrl, createTrustedSenderAssertion } = require('../electron/window-security');

async function run() {
  const notify = validateIpcPayload('app:notify', { title: '瓜包', body: '到家啦', silent: true });
  assert.equal(notify.body, '到家啦');
  assert.throws(() => validateIpcPayload('app:setAutoStart', 'yes'), /IPC_INVALID_ARGUMENT/);
  assert.throws(() => validateIpcPayload('call:open', '../secret'), /IPC_INVALID_ARGUMENT/);
  assert.throws(() => validateIpcPayload('pet:moveBy', { dx: Infinity, dy: 1 }), /IPC_INVALID_ARGUMENT/);

  let trustedCalls = 0;
  const handler = createValidatedIpcHandler({
    channel: 'app:setAutoStart',
    assertTrusted: () => { trustedCalls++; },
    handler: async (event, enabled) => enabled,
  });
  assert.equal(await handler({}, true), true);
  assert.equal(trustedCalls, 1);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-v07-'));
  const logFile = path.join(tempRoot, 'main.log');
  const broken = new EventEmitter();
  broken.writable = true;
  broken.destroyed = false;
  broken.write = () => {
    const error = new Error('broken pipe');
    error.code = 'EPIPE';
    throw error;
  };
  createSafeLogger({ stdout: broken, stderr: broken, logFile }).info('still alive');
  assert(fs.readFileSync(logFile, 'utf8').includes('still alive'));
  fs.rmSync(tempRoot, { recursive: true, force: true });

  const appUrl = 'http://localhost:3466';
  const petFile = path.join(__dirname, '..', 'electron', 'pet.html');
  assert(isAllowedWindowUrl('http://localhost:3466/call?slug=guabao', { appUrl }));
  assert(!isAllowedWindowUrl('https://example.com', { appUrl }));
  assert(isAllowedWindowUrl(new URL(`file:///${petFile.replace(/\\/g, '/')}`).href, { appUrl, localFiles: [petFile] }));

  const assertTrusted = createTrustedSenderAssertion({ appUrl });
  assert.equal(assertTrusted({ senderFrame: { url: `${appUrl}/chat` } }, 'ok'), true);
  assert.throws(
    () => assertTrusted({ senderFrame: { url: 'https://example.com/' } }, 'blocked'),
    error => error.code === 'IPC_UNTRUSTED_SENDER',
  );

  console.log('v0.7 electron boundaries: PASS');
}

run().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
