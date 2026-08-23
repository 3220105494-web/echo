const { app, BrowserWindow } = require('electron');
const assert = require('assert');

const targetUrl = process.env.LINGXI_TEST_URL || 'http://localhost:3466';

async function run() {
  const window = new BrowserWindow({
    width: 1180,
    height: 780,
    show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  const consoleErrors = [];
  window.webContents.on('console-message', (event, level, message) => {
    if (level >= 3) consoleErrors.push(message);
  });
  await window.loadURL(targetUrl);
  await new Promise(resolve => setTimeout(resolve, 1600));

  const desktop = await window.webContents.executeJavaScript(`(() => ({
    apiReady: Boolean(window.LingxiApi),
    flowReady: Boolean(window.LingxiConversationFlow?.createController),
    contacts: document.querySelectorAll('#contactList button.contact-item').length,
    views: Array.from(document.querySelectorAll('.side-nav [data-view]')).map(node => node.dataset.view),
    hasBrokenMe: document.body.textContent.includes('我的页面会在阶段四'),
    sidebarDisplay: getComputedStyle(document.getElementById('sidebar')).display,
  }))()`);
  assert.equal(desktop.apiReady, true);
  assert.equal(desktop.flowReady, true);
  assert(desktop.contacts > 0);
  assert.deepEqual(desktop.views, ['chat', 'memory', 'settings']);
  assert.equal(desktop.hasBrokenMe, false);
  assert.equal(desktop.sidebarDisplay, 'flex');

  const dialog = await window.webContents.executeJavaScript(`(async () => {
    const trigger = document.getElementById('btnNewContact');
    trigger.focus();
    trigger.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    const modal = document.getElementById('modalNewContact');
    const opened = modal.classList.contains('show');
    const focused = document.activeElement?.id;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 20));
    return { opened, focused, closed: !modal.classList.contains('show'), restored: document.activeElement === trigger };
  })()`);
  assert.deepEqual(dialog, { opened: true, focused: 'ncName', closed: true, restored: true });

  const voice = await window.webContents.executeJavaScript(`(() => {
    const node = addMessageBubble('[语音] 测试转文字', 'mine', {
      timestamp: Date.now(),
      isAudio: true,
      audioUrl: 'data:audio/wav;base64,UklGRg==',
    });
    const bubble = node.querySelector('.voice-bubble');
    const transcript = node.querySelector('.audio-text');
    transcript.hidden = true;
    bubble.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 120,
      clientY: 100,
    }));
    const menu = document.getElementById('voiceContextMenu');
    const action = document.getElementById('voiceContextTranscribe');
    const menuOpened = !menu.hidden;
    const actionLabel = action.querySelector('span:last-child')?.textContent;
    action.click();
    const result = {
      buttonTag: bubble.tagName,
      duration: node.querySelector('.voice-duration')?.textContent,
      hasSignal: Boolean(node.querySelector('.voice-signal')),
      menuOpened,
      actionLabel,
      transcriptShown: !transcript.hidden,
      transcriptText: transcript.textContent,
      menuClosed: menu.hidden,
    };
    node.remove();
    return result;
  })()`);
  assert.deepEqual(voice, {
    buttonTag: 'BUTTON',
    duration: '1″',
    hasSignal: true,
    menuOpened: true,
    actionLabel: '语音转文字',
    transcriptShown: true,
    transcriptText: '测试转文字',
    menuClosed: true,
  });

  const timestamps = await window.webContents.executeJavaScript(`(() => {
    const host = document.getElementById('messages');
    host.innerHTML = '';
    lastMsgTime = 0;
    const now = Date.now();
    addMessageBubble('第一句', 'mine', { timestamp: now - 12 * 60 * 1000 });
    addMessageBubble('连续回复', 'theirs', { timestamp: now - 11 * 60 * 1000 });
    addMessageBubble('隔了一会', 'mine', { timestamp: now - 4 * 60 * 1000 });
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    return {
      separators: host.querySelectorAll('.conversation-time').length,
      bubbleTimes: host.querySelectorAll('.btime').length,
      yesterdayLabel: formatConversationTime(yesterday.getTime()).startsWith('昨天 '),
    };
  })()`);
  assert.deepEqual(timestamps, { separators: 2, bubbleTimes: 0, yesterdayLabel: true });

  window.setSize(390, 760);
  await new Promise(resolve => setTimeout(resolve, 120));
  const mobile = await window.webContents.executeJavaScript(`(() => {
    const trigger = document.getElementById('btnMobileContacts');
    const visible = getComputedStyle(trigger).display !== 'none';
    trigger.click();
    const opened = document.body.classList.contains('mobile-contacts-open');
    document.getElementById('btnCloseContacts').click();
    return { visible, opened, closed: !document.body.classList.contains('mobile-contacts-open') };
  })()`);
  assert.deepEqual(mobile, { visible: true, opened: true, closed: true });
  assert.equal(consoleErrors.length, 0, consoleErrors.join('\n'));
  window.destroy();
}

app.whenReady().then(run).then(() => {
  console.log('v0.8 live renderer: PASS');
  app.quit();
}).catch(error => {
  process.stderr.write((error.stack || error.message) + '\n');
  app.exit(1);
});
