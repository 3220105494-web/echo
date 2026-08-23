const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createServerRecoveryController } = require('../electron/server-recovery');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'server', 'chat-app.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'assets', 'chat-app-v08.css'), 'utf8');
const api = fs.readFileSync(path.join(root, 'assets', 'lingxi-api.js'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server', 'chat-server.js'), 'utf8');

assert(html.includes('data-view="chat"'));
assert(html.includes('data-view="memory"'));
assert(html.includes('data-view="settings"'));
assert(!html.includes('data-view="me"'));
assert(!html.includes('>我的</span>'));
assert(!html.includes('桌宠联动'));
assert(html.includes('id="btnMobileContacts"'));
assert(html.includes('id="mobileNav"'));
assert(html.includes('role="dialog" aria-modal="true"'));
assert(html.includes('data-close-modal='));
assert(html.includes('markMessageFailed'));
assert(html.includes('saveDraft'));
assert(html.includes('keepFocusInsideModal'));
assert(html.includes('class="voice-duration"'));
assert(html.includes('id="voiceContextMenu"'));
assert(html.includes('id="voiceContextTranscribe"'));
assert(html.includes('bindVoiceBubbleInteractions'));
assert(html.includes('toggleVoiceTranscript'));
assert(html.includes('hydrateVoiceDuration'));
assert(html.includes('quietReplyDelay'));
assert(html.includes('waitForQuietDelivery'));
assert(!html.includes('createTypingIndicator'));
assert(html.includes('formatConversationTime'));
assert(html.includes("dayDifference === 1) return '昨天 '"));
assert(!html.includes('class="btime"'));
assert(html.includes("$('memoryPageTitle').textContent = '记忆盒子'"));
assert(!html.includes('瓜包的记忆盒子'));
assert(!html.includes('这些是灵犀会带进对话里的关系线索'));
assert(html.includes('/assets/lingxi-api.js?v=1.0.0'));
assert(html.includes('/assets/natural-conversation-flow.js?v=1.0.0'));
assert(html.includes('conversationFlow.receive(userMessage)'));
assert(html.includes('deferDeliveryCommit: true'));
assert(!html.includes('!text || !activeSlug || isWaiting'));
assert(html.includes('/assets/chat-app-v08.css?v=0.8.2'));
assert(css.includes(':focus-visible'));
assert(css.includes('prefers-reduced-motion'));
assert(css.includes('mobile-contacts-open'));
assert(css.includes('.message-retry'));
assert(css.includes('.voice-bubble.playing .voice-arc'));
assert(css.includes('.audio-text[hidden]'));
assert(css.includes('.voice-context-menu'));
assert(css.includes('.voice-context-menu[hidden]'));
assert(css.includes('.conversation-time'));
assert(api.includes('AbortController'));
assert(api.includes("health: () => request('/api/health'"));
assert(api.includes('appendMessages:'));
assert(api.includes('acknowledgeDelivery:'));
assert(server.includes("pathname === '/api/health'"));
assert(server.includes("MIME[ext]"));
assert.equal((server.match(/let ttsWarm = false/g) || []).length, 1);
assert(server.indexOf('let ttsWarm = false') < server.indexOf('http.createServer'));
const inlineScript = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
assert(inlineScript, 'chat inline script should be present');
new Function(inlineScript[1]);

let clock = 1000;
const recovery = createServerRecoveryController({
  maxAttempts: 3,
  windowMs: 10000,
  baseDelayMs: 100,
  maxDelayMs: 1000,
  now: () => clock,
});
assert.deepEqual(recovery.nextAttempt(), { allowed: true, attempts: 1, delayMs: 100 });
assert.deepEqual(recovery.nextAttempt(), { allowed: true, attempts: 2, delayMs: 200 });
assert.deepEqual(recovery.nextAttempt(), { allowed: true, attempts: 3, delayMs: 400 });
assert.equal(recovery.nextAttempt().allowed, false);
clock += 10001;
assert.deepEqual(recovery.nextAttempt(), { allowed: true, attempts: 1, delayMs: 100 });

console.log('v0.8 chat-first UI and recovery: PASS');
