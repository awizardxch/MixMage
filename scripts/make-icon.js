// Draws the app icon (build/icon.png, 512×512) with Electron's own renderer, so the emoji is in color.
//   npx electron scripts/make-icon.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const html = `<!DOCTYPE html><html><body style="margin:0;background:transparent">
<div style="position:relative;width:512px;height:512px;border-radius:112px;overflow:hidden;
  background:radial-gradient(circle at 50% 42%, #3a1810 0%, #181a1f 58%, #101114 100%);box-shadow:inset 0 0 0 10px #ff5a36">
  <div id="bars" style="position:absolute;left:52px;right:52px;top:0;bottom:0;display:flex;align-items:center;gap:9px"></div>
  <div style="position:absolute;inset:0;display:grid;place-items:center;font:250px 'Segoe UI Emoji';
    filter:drop-shadow(0 10px 24px rgba(0,0,0,.7))">🪄</div>
</div>
<script>
  const h = [22,40,64,96,140,180,214,236,214,180,140,96,64,40,22];
  for (const v of h) {
    const b = document.createElement('div');
    b.style.cssText = 'flex:1;border-radius:14px;background:linear-gradient(#ffb199,#ff5a36);opacity:.85;height:' + (v * 1.45) + 'px';
    document.getElementById('bars').appendChild(b);
  }
</script></body></html>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 512, height: 512, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await new Promise((r) => setTimeout(r, 500));
  const img = (await win.webContents.capturePage({ x: 0, y: 0, width: 512, height: 512 })).resize({ width: 512, height: 512 });
  const out = path.join(__dirname, '..', 'build', 'icon.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, img.toPNG());
  console.log('wrote', out);
  app.quit();
});
