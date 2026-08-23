const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outputDir = path.join(__dirname, '..', '.codex_tmp', 'ui-v08');
const targetUrl = process.env.LINGXI_CAPTURE_URL || 'http://localhost:3479';

async function capture(window, name) {
  await window.loadURL(targetUrl);
  await new Promise(resolve => setTimeout(resolve, 1800));
  const image = await window.webContents.capturePage();
  fs.writeFileSync(path.join(outputDir, name), image.toPNG());
}

async function captureView(window, view, name) {
  await window.webContents.executeJavaScript(`document.querySelector('.side-nav [data-view="${view}"]').click()`);
  await new Promise(resolve => setTimeout(resolve, 350));
  const image = await window.webContents.capturePage();
  fs.writeFileSync(path.join(outputDir, name), image.toPNG());
}

async function captureVoice(window, name) {
  await window.webContents.executeJavaScript(`(() => {
    document.getElementById('messages').innerHTML = '';
    addMessageBubble('[语音] 刚下班回来，瘫着呢', 'theirs', {
      timestamp: Date.now(),
      isAudio: true,
      audioUrl: '/api/characters/guabao/voice-cache/file/call/comfort_1.wav',
    });
    addMessageBubble('[语音] 嗯嗯，那你好好休息', 'mine', {
      timestamp: Date.now(),
      isAudio: true,
      audioUrl: '/api/characters/guabao/voice-cache/file/call/listen_1.wav',
    });
    const firstVoice = document.querySelector('.msg.theirs .voice-bubble');
    const rect = firstVoice.getBoundingClientRect();
    firstVoice.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: rect.right - 12,
      clientY: rect.bottom + 6,
    }));
  })()`);
  await new Promise(resolve => setTimeout(resolve, 450));
  const image = await window.webContents.capturePage();
  fs.writeFileSync(path.join(outputDir, name), image.toPNG());
}

app.whenReady().then(async () => {
  fs.mkdirSync(outputDir, { recursive: true });
  const desktop = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  const mobile = new BrowserWindow({
    width: 390,
    height: 760,
    show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  await Promise.all([
    capture(desktop, 'desktop.png'),
    capture(mobile, 'mobile.png'),
  ]);
  await captureVoice(desktop, 'voice-bubbles.png');
  await captureView(desktop, 'memory', 'memory.png');
  await captureView(desktop, 'settings', 'settings.png');
  desktop.destroy();
  mobile.destroy();
  app.quit();
}).catch(error => {
  process.stderr.write(error.stack || error.message);
  app.exit(1);
});
