'use strict';
// Runs suite.js inside a real, isolated, windowless VS Code. Set VSCODE_BIN if it isn't found.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..', '..');
const bin = process.env.VSCODE_BIN || ['/usr/share/code/code', '/opt/visual-studio-code/code'].find((p) => fs.existsSync(p));
if (!bin) { console.error('Set VSCODE_BIN to the VS Code executable.'); process.exit(1); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'avt-'));
const work = path.join(tmp, 'work');
fs.mkdirSync(work);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VSCODE_(?!BIN)|ELECTRON_)/.test(k)));

const srv = net.createServer().listen(0, '127.0.0.1', () => {
  const { port } = srv.address();
  srv.close(() => {
    const child = spawn(bin, [work, '--ozone-platform=headless', '--disable-gpu', '--no-sandbox', `--remote-debugging-port=${port}`,
      `--user-data-dir=${path.join(tmp, 'u')}`, `--extensions-dir=${path.join(tmp, 'e')}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
      '--disable-updates', '--disable-telemetry', `--extensionDevelopmentPath=${process.env.EXT_PATH || root}`, `--extensionTestsPath=${path.join(__dirname, 'suite.js')}`],
    { env: { ...env, TEST_PORT: String(port), TEST_WORK: work }, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    const timer = setTimeout(() => child.kill(), 120000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      const result = path.join(work, 'result.txt');
      console.log(fs.existsSync(result) ? fs.readFileSync(result, 'utf8') : log.slice(-4000));
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      process.exit(code || 0);
    });
  });
});
