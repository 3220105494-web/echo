const fs = require('fs');
const path = require('path');
const util = require('util');

function formatLine(level, values) {
  const message = values.map(value => (
    typeof value === 'string' ? value : util.inspect(value, { depth: 4, breakLength: 140 })
  )).join(' ');
  return `${new Date().toISOString()} [${level}] ${message}\n`;
}

function createSafeLogger({ stdout = process.stdout, stderr = process.stderr, logFile } = {}) {
  let stdoutBroken = false;
  let stderrBroken = false;

  function guard(stream, markBroken) {
    if (!stream || typeof stream.on !== 'function') return;
    stream.on('error', error => {
      if (error?.code === 'EPIPE' || error?.code === 'ERR_STREAM_DESTROYED') markBroken();
    });
  }

  guard(stdout, () => { stdoutBroken = true; });
  guard(stderr, () => { stderrBroken = true; });

  function appendFallback(line) {
    if (!logFile) return;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, line, 'utf8');
    } catch (error) {}
  }

  function write(level, values, target) {
    const line = formatLine(level, values);
    const broken = target === stderr ? stderrBroken : stdoutBroken;
    if (!broken && target && target.writable !== false && !target.destroyed) {
      try {
        target.write(line);
        return;
      } catch (error) {
        if (target === stderr) stderrBroken = true;
        else stdoutBroken = true;
      }
    }
    appendFallback(line);
  }

  return {
    info: (...values) => write('INFO', values, stdout),
    warn: (...values) => write('WARN', values, stderr),
    error: (...values) => write('ERROR', values, stderr),
  };
}

module.exports = { createSafeLogger };
