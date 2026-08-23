const { spawn } = require('child_process');

const electronBinary = require('electron');
const args = process.argv.slice(2);

if (!args.length) {
  console.error('Usage: node scripts/run-electron-node.js <script> [...args]');
  process.exit(2);
}

const child = spawn(electronBinary, args, {
  cwd: process.cwd(),
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: 'inherit',
  windowsHide: true,
});

child.on('error', error => {
  console.error(error.message);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`Electron Node runtime exited with signal ${signal}`);
    process.exit(1);
  }
  process.exit(code || 0);
});
