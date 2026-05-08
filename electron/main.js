/**
 * Echo Chat - Electron 主进程
 * 启动 Node.js 聊天服务器 + 创建桌面窗口
 */
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { fork } = require('child_process');
const path = require('path');
const http = require('http');

const SERVER_PORT = 3456;
const SERVER_SCRIPT = path.join(__dirname, '..', 'server', 'chat-server.js');
const APP_URL = `http://localhost:${SERVER_PORT}/app`;

let mainWindow;
let serverProcess;

function startServer() {
  return new Promise((resolve, reject) => {
    serverProcess = fork(SERVER_SCRIPT, [], {
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, ELECTRON_RUN: '1' },
    });

    serverProcess.stdout.on('data', (data) => {
      console.log(`[server] ${data.toString().trim()}`);
    });

    serverProcess.stderr.on('data', (data) => {
      console.error(`[server:err] ${data.toString().trim()}`);
    });

    serverProcess.on('error', reject);
    serverProcess.on('exit', (code) => {
      console.log(`[server] 进程退出 (code: ${code})`);
    });

    // 轮询等待服务器就绪
    const maxRetries = 30;
    let retries = 0;

    function checkReady() {
      retries++;
      const req = http.get(`http://localhost:${SERVER_PORT}/api/characters`, (res) => {
        if (res.statusCode === 200) {
          console.log('[Electron] ✅ 服务器已就绪');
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

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    minWidth: 800,
    minHeight: 500,
    title: 'Echo Chat',
    icon: path.join(__dirname, '..', '.claude', 'skills', 'echo', 'echoes', 'example_xiaomei', 'avatar.jpg'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.loadURL(APP_URL);

  // 移除菜单栏，更干净
  mainWindow.setMenuBarVisibility(false);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // 自定义标题
  mainWindow.on('page-title-updated', (e) => {
    e.preventDefault();
  });
}

// IPC: 原生文件对话框
ipcMain.handle('dialog:openFile', async (event, options) => {
  const result = await dialog.showOpenDialog(mainWindow, options);
  return result;
});

ipcMain.handle('dialog:saveFile', async (event, options) => {
  const result = await dialog.showSaveDialog(mainWindow, options);
  return result;
});

app.whenReady().then(async () => {
  try {
    await startServer();
    createWindow();
  } catch (e) {
    console.error('[Electron] ❌ 启动失败:', e.message);
    dialog.showErrorBox('启动失败', `无法启动服务器：${e.message}\n\n请确保端口 ${SERVER_PORT} 未被占用。`);
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (serverProcess) {
    serverProcess.kill();
    serverProcess = null;
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (serverProcess) {
    serverProcess.kill();
    serverProcess = null;
  }
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  }
});
