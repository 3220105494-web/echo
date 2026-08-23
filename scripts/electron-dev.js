#!/usr/bin/env node
/**
 * Isolated Electron dev launcher for the E-drive Lingxi build.
 *
 * This launcher deliberately does not copy files into Electron's global
 * resources/app directory. It starts this workspace directly and uses a
 * separate port/userData identity so it does not collide with the C-drive
 * Claude build.
 */
const path = require('path');
const fs = require('fs');
const { spawn, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.ECHO_SERVER_PORT || 3466);
const electronBin = require('electron');
const projectPython = path.join(ROOT, '.venv311', 'Scripts', 'python.exe');
const foreground = process.env.ECHO_DEV_FOREGROUND === '1';
const logDir = path.join(ROOT, '.codex_tmp', 'logs');
const logFile = path.join(logDir, 'lingxi-electron.log');

function killPort(port) {
  try {
    const netstat = execSync('netstat -ano', { encoding: 'utf-8', timeout: 3000, windowsHide: true });
    for (const line of netstat.split('\n')) {
      if (!line.includes(`:${port}`) || !line.includes('LISTENING')) continue;
      const parts = line.trim().split(/\s+/);
      const pid = parts[parts.length - 1];
      try {
        execSync(`taskkill /F /PID ${pid}`, { timeout: 3000, windowsHide: true });
        console.log(`[Dev] Killed process ${pid} on port ${port}`);
      } catch (e) {}
    }
  } catch (e) {}
}

killPort(PORT);

console.log(`[Dev] Starting Lingxi Dev on port ${PORT}`);
console.log(`[Dev] Workspace: ${ROOT}`);

let stdio = 'inherit';
if (!foreground) {
  fs.mkdirSync(logDir, { recursive: true });
  const logFd = fs.openSync(logFile, 'a');
  stdio = ['ignore', logFd, logFd];
}

const child = spawn(electronBin, [ROOT], {
  cwd: ROOT,
  stdio,
  detached: !foreground,
  windowsHide: false,
  env: {
    ...process.env,
    ECHO_SERVER_PORT: String(PORT),
    ECHOES_DIR_ROOT: path.join(ROOT, '.claude', 'skills', 'echo', 'echoes'),
    ECHO_PYTHON: projectPython,
    ECHO_DISABLE_PET: '1',
  },
});

if (!foreground) {
  child.unref();
  console.log(`[Dev] Lingxi started independently (PID ${child.pid})`);
  console.log(`[Dev] Log: ${logFile}`);
  process.exit(0);
}

child.on('exit', (code) => {
  console.log(`[Dev] Electron exited (code: ${code})`);
  process.exit(code || 0);
});

child.on('error', (err) => {
  console.error('[Dev] Launch failed:', err.message);
  process.exit(1);
});

process.on('SIGINT', () => { child.kill(); process.exit(); });
process.on('SIGTERM', () => { child.kill(); process.exit(); });
