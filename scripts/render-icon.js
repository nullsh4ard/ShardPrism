const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

function writeDataUrl(dataUrl, outPath) {
  const base64Png = dataUrl.replace(/^data:image\/png;base64,/, '');
  const buf = Buffer.from(base64Png, 'base64');
  fs.writeFileSync(outPath, buf);
  return buf.length;
}

app.whenReady().then(async () => {
  const root = path.join(__dirname, '..');
  const osSvgPath = path.join(root, 'build', 'icon.svg');
  const osPngPath = path.join(root, 'build', 'icon.png');
  const markSvgPath = path.join(root, 'src', 'renderer', 'assets', 'brand-mark.svg');
  const extPngPath = path.join(root, 'extension', 'icon.png');

  const osSvgBase64 = Buffer.from(fs.readFileSync(osSvgPath, 'utf8'), 'utf8').toString('base64');
  const markSvgBase64 = Buffer.from(fs.readFileSync(markSvgPath, 'utf8'), 'utf8').toString('base64');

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
<canvas id="c"></canvas>
<script>
  window.__renderSvg = (base64, size, cornerRadius) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.getElementById('c');
      c.width = size;
      c.height = size;
      const ctx = c.getContext('2d');
      ctx.clearRect(0, 0, size, size);
      if (cornerRadius > 0) {
        const r = cornerRadius;
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(r, 0);
        ctx.lineTo(size - r, 0);
        ctx.quadraticCurveTo(size, 0, size, r);
        ctx.lineTo(size, size - r);
        ctx.quadraticCurveTo(size, size, size - r, size);
        ctx.lineTo(r, size);
        ctx.quadraticCurveTo(0, size, 0, size - r);
        ctx.lineTo(0, r);
        ctx.quadraticCurveTo(0, 0, r, 0);
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(img, 0, 0, size, size);
        ctx.restore();
      } else {
        ctx.drawImage(img, 0, 0, size, size);
      }
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = () => reject(new Error('Failed to load SVG into Image'));
    img.src = 'data:image/svg+xml;base64,' + base64;
  });
</script>
</body>
</html>`;

  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));

  const osUrl = await win.webContents.executeJavaScript(`window.__renderSvg(${JSON.stringify(osSvgBase64)}, 1024, 0)`);
  const osBytes = writeDataUrl(osUrl, osPngPath);
  console.log(`Rendered OS icon: ${osPngPath} (1024x1024, ${osBytes} bytes)`);

  const extUrl = await win.webContents.executeJavaScript(`window.__renderSvg(${JSON.stringify(markSvgBase64)}, 128, 28)`);
  const extBytes = writeDataUrl(extUrl, extPngPath);
  console.log(`Rendered extension icon: ${extPngPath} (128x128, ${extBytes} bytes)`);

  win.destroy();
  app.exit(0);
}).catch((err) => {
  console.error('Failed to render icon:', err);
  app.exit(1);
});
