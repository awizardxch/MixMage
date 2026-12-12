// Builds bin/mixmage-asio.exe (the ASIO monitor, native/asio-monitor.cpp) with the Visual Studio C++
// build tools. Windows only; `npm run asio`, and `npm run dist` runs it first.
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

if (process.platform !== 'win32') { console.log('ASIO monitor: Windows only, skipped'); process.exit(0); }
const root = path.join(__dirname, '..');
const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
let vs = '';
try {
  vs = execFileSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding: 'utf8' }).trim();
} catch {}
if (!vs) { console.error('Visual Studio C++ build tools not found (install "Desktop development with C++").'); process.exit(1); }
const vcvars = path.join(vs, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
const obj = fs.mkdtempSync(path.join(os.tmpdir(), 'mixmage-asio-'));
fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
const src = path.join(root, 'native', 'asio-monitor.cpp');
const exe = path.join(root, 'bin', 'mixmage-asio.exe');
const cmd = `"${vcvars}" >nul && cl /nologo /O2 /EHsc /MT /std:c++17 /W3 /D_CRT_SECURE_NO_WARNINGS "${src}" /Fe"${exe}" /Fo"${obj}\\\\" ole32.lib advapi32.lib user32.lib`;
const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], { stdio: 'inherit', windowsVerbatimArguments: true });
fs.rmSync(obj, { recursive: true, force: true });
if (r.status !== 0) process.exit(r.status || 1);
console.log(`built ${path.relative(root, exe)}`);
