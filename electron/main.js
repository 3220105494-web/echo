/**
 * 灵犀 - Electron 主进程（完整桌面应用）
 *
 * 功能：
 *  - 内嵌聊天服务器
 *  - 系统托盘（最小化到托盘）
 *  - 原生消息通知
 *  - 开机自启（可选）
 *  - 单实例锁（防止重复启动）
 *  - 关闭窗口最小化到托盘
 */
const { app, BrowserWindow, dialog, ipcMain, Tray, Menu, Notification, nativeImage, screen, session } = require('electron');
const { fork } = require('child_process');
const path = require('path');
const http = require('http');
const fs = require('fs');
const { createSafeLogger } = require('./safe-logger');
const { createValidatedIpcHandler } = require('./ipc-contracts');
const { isAllowedWindowUrl, attachWindowSecurity, createTrustedSenderAssertion } = require('./window-security');
const { createServerRecoveryController } = require('./server-recovery');

const logger = createSafeLogger({
  logFile: path.join(__dirname, '..', '.codex_tmp', 'logs', 'lingxi-main.log'),
});

const APP_NAME = '灵犀 Dev';
app.setName(APP_NAME);
app.setAppUserModelId('com.lingxi.chat');
app.setPath('userData', path.join(app.getPath('appData'), APP_NAME));

const SERVER_PORT = Number(process.env.ECHO_SERVER_PORT || process.env.PORT || 3466);
process.env.ECHO_SERVER_PORT = String(SERVER_PORT);
process.env.ECHOES_DIR_ROOT = path.join(__dirname, '..', '.claude', 'skills', 'echo', 'echoes');
const SERVER_SCRIPT = path.join(__dirname, '..', 'server', 'chat-server.js');
const APP_URL = `http://localhost:${SERVER_PORT}`;
const DISABLE_PET = process.env.ECHO_DISABLE_PET !== '0';
const PET_FILE = path.join(__dirname, 'pet.html');
const assertTrustedIpcSender = createTrustedSenderAssertion({ appUrl: APP_URL, localFiles: [PET_FILE] });

// ---- 图标 ----
const ICON_PATH = path.join(__dirname, '..', 'assets', 'lingxi-logo.ico');
let appIcon;
try { appIcon = nativeImage.createFromPath(ICON_PATH); } catch (e) { appIcon = null; }

// ---- 全局状态 ----
let mainWindow = null;
let petWindow = null;
let callWindow = null;
let serverProcess = null;
let tray = null;
let isQuitting = false;
let autoStartEnabled = false;
let petState = 'idle';
let serverReady = false;
let serverRestartTimer = null;
const serverRecovery = createServerRecoveryController({ maxAttempts: 3, windowMs: 5 * 60 * 1000 });

function getPetConfigPath() {
  return path.join(app.getPath('userData'), 'pet-config.json');
}

function loadPetConfig() {
  try {
    const file = getPetConfigPath();
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {
    logger.warn('[Pet] 读取配置失败:', e.message);
  }
  return { x: 80, y: 120, visible: true };
}

function savePetConfig(nextConfig) {
  try {
    const current = loadPetConfig();
    fs.writeFileSync(getPetConfigPath(), JSON.stringify({ ...current, ...nextConfig }, null, 2), 'utf-8');
  } catch (e) {
    logger.warn('[Pet] 保存配置失败:', e.message);
  }
}

// ============================================================
// 单实例锁（Electron 26+）
// ============================================================
if (typeof app.requestSingleInstanceLock === 'function') {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) { app.quit(); }
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    if (!DISABLE_PET && petWindow) petWindow.show();
  });
}

// ============================================================
// 服务端
// ============================================================
function startServer() {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = fork(SERVER_SCRIPT, [], {
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        ELECTRON_RUN: '1',
        ECHO_SERVER_PORT: String(SERVER_PORT),
        ECHOES_DIR_ROOT: process.env.ECHOES_DIR_ROOT,
      },
    });

    serverProcess = child;
    child.stdout.on('data', (data) => {
      logger.info(`[server] ${data.toString().trim()}`);
    });

    child.stderr.on('data', (data) => {
      logger.error(`[server:err] ${data.toString().trim()}`);
    });

    child.on('error', error => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on('exit', (code) => {
      logger.info(`[server] 进程退出 (code: ${code})`);
      if (serverProcess === child) serverProcess = null;
      serverReady = false;
      if (!settled) {
        settled = true;
        reject(new Error(`服务器提前退出 (${code})`));
        return;
      }
      if (!isQuitting) scheduleServerRecovery(code);
    });

    const maxRetries = 30;
    let retries = 0;

    function checkReady() {
      retries++;
      const req = http.get(`http://localhost:${SERVER_PORT}/api/characters`, (res) => {
        if (res.statusCode === 200) {
          settled = true;
          serverReady = true;
          logger.info('[Electron] 服务器已就绪');
          resolve();
        } else if (retries < maxRetries) {
          setTimeout(checkReady, 500);
        } else {
          reject(new Error('服务器启动超时'));
        }
      });
      req.on('error', () => {
        if (retries < maxRetries) {
          setTimeout(checkReady, 500);
        } else {
          reject(new Error('服务器启动超时'));
        }
      });
      req.end();
    }

    setTimeout(checkReady, 1000);
  });
}

function scheduleServerRecovery(exitCode) {
  if (serverRestartTimer || isQuitting) return;
  const attempt = serverRecovery.nextAttempt();
  if (!attempt.allowed) {
    logger.error('[Electron] 服务器连续退出，已停止自动重启', { exitCode, ...serverRecovery.snapshot() });
    return;
  }
  logger.warn(`[Electron] ${attempt.delayMs}ms 后尝试恢复服务器 (${attempt.attempts}/3)`);
  serverRestartTimer = setTimeout(async () => {
    serverRestartTimer = null;
    try {
      await startServer();
      logger.info('[Electron] 服务器已恢复');
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reloadIgnoringCache();
    } catch (error) {
      logger.error('[Electron] 服务器恢复失败:', error.message);
      scheduleServerRecovery('restart_failed');
    }
  }, attempt.delayMs);
}

// ============================================================
// 窗口
// ============================================================
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    minWidth: 800,
    minHeight: 500,
    title: '灵犀',
    icon: ICON_PATH,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    show: false,
  });

  mainWindow.loadURL(APP_URL);
  attachWindowSecurity(mainWindow, { appUrl: APP_URL });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.on('page-title-updated', (e) => e.preventDefault());

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // 关闭窗口 → 隐藏到托盘（非退出）
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function createPetWindow() {
  if (DISABLE_PET) return null;

  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.show();
    return;
  }

  const config = loadPetConfig();
  const petWidth = 180;
  const petHeight = 220;
  const savedX = Number.isFinite(config.x) ? config.x : 80;
  const savedY = Number.isFinite(config.y) ? config.y : 120;
  const display = screen.getDisplayNearestPoint({ x: savedX, y: savedY });
  const area = display.workArea;
  const clampedX = Math.min(Math.max(savedX, area.x), area.x + area.width - petWidth);
  const clampedY = Math.min(Math.max(savedY, area.y), area.y + area.height - petHeight);
  petWindow = new BrowserWindow({
    width: petWidth,
    height: petHeight,
    x: clampedX,
    y: clampedY,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'pet-preload.js'),
    },
  });

  petWindow.loadFile(PET_FILE);
  attachWindowSecurity(petWindow, { appUrl: APP_URL, localFiles: [PET_FILE] });
  petWindow.setMenuBarVisibility(false);
  petWindow.setAlwaysOnTop(true, 'floating');

  petWindow.once('ready-to-show', () => {
    if (config.visible !== false) petWindow.show();
    petWindow.webContents.send('pet:state-changed', petState);
  });

  petWindow.on('moved', () => {
    if (!petWindow || petWindow.isDestroyed()) return;
    const [x, y] = petWindow.getPosition();
    savePetConfig({ x, y });
  });

  petWindow.on('hide', () => savePetConfig({ visible: false }));
  petWindow.on('show', () => savePetConfig({ visible: true }));
  petWindow.on('closed', () => { petWindow = null; });

  petWindow.webContents.on('context-menu', () => {
    const menu = Menu.buildFromTemplate([
      {
        label: '打开聊天窗口',
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: '语音通话',
        click: () => {
          createCallWindow('xiaoyu');
          setPetState('calling');
        },
      },
      { type: 'separator' },
      { label: '状态：空闲', click: () => setPetState('idle') },
      { label: '状态：聆听', click: () => setPetState('listening') },
      { label: '状态：思考', click: () => setPetState('thinking') },
      { label: '状态：说话', click: () => setPetState('speaking') },
      { type: 'separator' },
      { label: '隐藏桌宠', click: () => petWindow && petWindow.hide() },
    ]);
    menu.popup({ window: petWindow });
  });
}

function createCallWindow(slug = 'xiaoyu') {
  if (callWindow && !callWindow.isDestroyed()) {
    callWindow.show();
    callWindow.focus();
    callWindow.webContents.send('call:set-character', slug);
    return;
  }

  callWindow = new BrowserWindow({
    width: 420,
    height: 640,
    minWidth: 360,
    minHeight: 560,
    title: '灵犀语音通话',
    icon: ICON_PATH,
    resizable: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'call-preload.js'),
    },
  });

  callWindow.loadURL(`${APP_URL}/call?slug=${encodeURIComponent(slug)}`);
  attachWindowSecurity(callWindow, { appUrl: APP_URL });
  callWindow.setMenuBarVisibility(false);
  callWindow.on('page-title-updated', (e) => e.preventDefault());
  callWindow.once('ready-to-show', () => {
    callWindow.show();
    setPetState('calling');
  });
  callWindow.on('closed', () => {
    callWindow = null;
    setPetState('idle');
  });
}

function setPetState(nextState) {
  const allowed = new Set([
    'idle',
    'listening',
    'thinking',
    'speaking',
    'happy',
    'sad',
    'worried',
    'moved',
    'shy',
    'coquettish',
    'angry',
    'sleeping',
    'calling',
    'offline',
  ]);
  petState = allowed.has(nextState) ? nextState : 'idle';
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send('pet:state-changed', petState);
  }
  return petState;
}

// ============================================================
// 系统托盘
// ============================================================
function createTray() {
  // 使用品牌图标做托盘图标。
  let trayIcon = appIcon;
  if (trayIcon) {
    trayIcon = trayIcon.resize({ width: 16, height: 16 });
  } else {
    // 回退：纯色小方块
    trayIcon = nativeImage.createEmpty();
  }

  tray = new Tray(trayIcon);
  tray.setToolTip('灵犀');

  const contextMenuTemplate = [
    {
      label: '显示窗口',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: '语音通话',
      click: () => createCallWindow('guabao'),
    },
    { type: 'separator' },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: autoStartEnabled,
      click: (menuItem) => {
        autoStartEnabled = menuItem.checked;
        app.setLoginItemSettings({ openAtLogin: autoStartEnabled });
      },
    },
    { type: 'separator' },
    {
      label: '退出灵犀',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ];

  if (!DISABLE_PET) {
    contextMenuTemplate.splice(1, 0, {
      label: '显示/隐藏桌宠',
      click: () => {
        if (!petWindow || petWindow.isDestroyed()) createPetWindow();
        else if (petWindow.isVisible()) petWindow.hide();
        else petWindow.show();
      },
    });
  }

  const contextMenu = Menu.buildFromTemplate(contextMenuTemplate);

  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// ============================================================
// IPC 处理器
// ============================================================
function registerIpcHandler(channel, handler, options = {}) {
  ipcMain.handle(channel, createValidatedIpcHandler({
    channel,
    handler,
    assertTrusted: assertTrustedIpcSender,
    ...options,
  }));
}

registerIpcHandler('dialog:openFile', async (event, options) => {
  const result = await dialog.showOpenDialog(mainWindow, options);
  return result;
});

registerIpcHandler('dialog:saveFile', async (event, options) => {
  const result = await dialog.showSaveDialog(mainWindow, options);
  return result;
});

registerIpcHandler('app:getInfo', () => {
  return {
    isElectron: true,
    autoStart: autoStartEnabled,
    version: app.getVersion(),
  };
});

registerIpcHandler('app:setAutoStart', (event, enabled) => {
  autoStartEnabled = enabled;
  app.setLoginItemSettings({ openAtLogin: enabled });
  return true;
});

registerIpcHandler('app:getAutoStart', () => {
  return autoStartEnabled;
});

registerIpcHandler('pet:getState', () => petState);

registerIpcHandler('pet:setState', (event, state) => setPetState(state));

registerIpcHandler('app:getServerUrl', () => APP_URL);

registerIpcHandler('pet:moveBy', (event, { dx, dy }) => {
  if (!petWindow || petWindow.isDestroyed()) return false;
  const safeDx = Number(dx);
  const safeDy = Number(dy);
  if (!Number.isFinite(safeDx) || !Number.isFinite(safeDy)) return false;
  const [x, y] = petWindow.getPosition();
  const nextX = Math.round(x + safeDx);
  const nextY = Math.round(y + safeDy);
  petWindow.setPosition(nextX, nextY);
  savePetConfig({ x: nextX, y: nextY });
  return true;
}, { mapArgs: args => ({ dx: args[0], dy: args[1] }) });

registerIpcHandler('pet:toggle', () => {
  if (DISABLE_PET) return false;

  if (!petWindow || petWindow.isDestroyed()) {
    createPetWindow();
    return true;
  }
  if (petWindow.isVisible()) {
    petWindow.hide();
    return false;
  }
  petWindow.show();
  return true;
});

registerIpcHandler('pet:openChat', () => {
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  }
  return true;
});

registerIpcHandler('call:open', (event, slug) => {
  createCallWindow(slug || 'xiaoyu');
  return true;
});

registerIpcHandler('call:close', () => {
  if (callWindow && !callWindow.isDestroyed()) callWindow.close();
  return true;
});

// 原生通知
registerIpcHandler('app:notify', (event, { title, body, icon, silent }) => {
  if (!Notification.isSupported()) return false;

  const opts = { title: title || '灵犀', body, silent: silent || false };
  if (icon) opts.icon = nativeImage.createFromDataURL(icon);

  const notification = new Notification(opts);
  notification.on('click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
  notification.show();
  return true;
});

ipcMain.on('window:minimizeToTray', (event) => {
  assertTrustedIpcSender(event, 'window:minimizeToTray');
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
});

function configureSessionSecurity() {
  const isTrustedWebContents = webContents => {
    const candidate = webContents?.getURL?.() || '';
    return isAllowedWindowUrl(candidate, { appUrl: APP_URL });
  };
  session.defaultSession.setPermissionCheckHandler((webContents, permission) => (
    permission === 'media' && isTrustedWebContents(webContents)
  ));
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(permission === 'media' && isTrustedWebContents(webContents));
  });
}

// ============================================================
// 生命周期
// ============================================================
app.whenReady().then(async () => {
  // 读取开机自启状态
  autoStartEnabled = app.getLoginItemSettings().openAtLogin;

  try {
    configureSessionSecurity();
    await startServer();
    createWindow();
    if (!DISABLE_PET) createPetWindow();
    createTray();
  } catch (e) {
    logger.error('[Electron] 启动失败:', e.message);
    dialog.showErrorBox('启动失败', `无法启动服务器：${e.message}\n\n请确保端口 ${SERVER_PORT} 未被占用。`);
    app.quit();
  }
});

app.on('window-all-closed', () => {
  // macOS 不退出，Windows 走托盘逻辑
  if (process.platform !== 'darwin') {
    // 不 quit，保持在托盘
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  if (serverRestartTimer) {
    clearTimeout(serverRestartTimer);
    serverRestartTimer = null;
  }
  if (serverProcess) {
    serverProcess.kill();
    serverProcess = null;
  }
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
  if (!DISABLE_PET && (!petWindow || petWindow.isDestroyed())) createPetWindow();
});
