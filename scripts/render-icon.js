const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

app.whenReady().then(async () => {
  const svgPath = path.join(__dirname, '..', 'build', 'icon.svg');
  const outPath = path.join(__dirname, '..', 'build', 'icon.png');
  const svgData = fs.readFileSync(svgPath, 'utf8');
  const svgBase64 = Buffer.from(svgData, 'utf8').toString('base64');

  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"></head>
<body>
<canvas id="c" width="1024" height="1024"></canvas>
<script>
  window.__renderSvg = () => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.getElementById('c');
      const ctx = c.getContext('2d');
      ctx.clearRect(0, 0, 1024, 1024);
      ctx.drawImage(img, 0, 0, 1024, 1024);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = (e) => reject(new Error('Failed to load SVG into Image'));
    img.src = 'data:image/svg+xml;base64,${svgBase64}';
  });
</script>
</body>
</html>`;

  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  const dataUrl = await win.webContents.executeJavaScript('window.__renderSvg()');
  const base64Png = dataUrl.replace(/^data:image\/png;base64,/, '');
  const buf = Buffer.from(base64Png, 'base64');
  fs.writeFileSync(outPath, buf);

  console.log(`Rendered icon: ${outPath} (1024x1024, ${buf.length} bytes)`);
  win.destroy();
  app.exit(0);
}).catch((err) => {
  console.error('Failed to render icon:', err);
  app.exit(1);
});
