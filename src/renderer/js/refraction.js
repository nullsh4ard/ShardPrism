/* ============================================================================
   ShardPrism Optical Apple Liquid Glass Engine (iOS/macOS 26)
   - Procedural squircle rim-lens displacement maps on <canvas>
   - Chained SVG feImage + feDisplacementMap + per-channel RGB edge dispersion
   - Pointer/touch-reactive specular rim light (--mx, --my, --rim-angle)
   - Respects prefers-reduced-motion & prefers-reduced-transparency
   ============================================================================ */
(() => {
  'use strict';

  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const reducedTransparency = window.matchMedia && window.matchMedia('(prefers-reduced-transparency: reduce)').matches;

  function buildSquircleLensDataUrl(size, radius, rimWidth, strength) {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const half = size / 2;
    const inner = half - radius;

    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const px = x + 0.5 - half;
        const py = y + 0.5 - half;
        const ax = Math.abs(px) - inner;
        const ay = Math.abs(py) - inner;
        const qx = Math.max(ax, 0);
        const qy = Math.max(ay, 0);
        const outside = Math.hypot(qx, qy);
        const inside = Math.min(Math.max(ax, ay), 0);
        const sd = outside + inside - radius;

        let dx = 0;
        let dy = 0;
        if (sd <= 0 && sd >= -rimWidth) {
          const t = 1 - Math.abs(sd) / rimWidth;
          const curve = t * t * (3 - 2 * t);
          let nx = 0;
          let ny = 0;
          if (outside > 0.0001) {
            nx = (px >= 0 ? qx : -qx) / outside;
            ny = (py >= 0 ? qy : -qy) / outside;
          } else if (ax > ay) {
            nx = px >= 0 ? 1 : -1;
          } else {
            ny = py >= 0 ? 1 : -1;
          }
          dx = -nx * curve * strength;
          dy = -ny * curve * strength;
        }

        const i = (y * size + x) * 4;
        data[i] = Math.max(0, Math.min(255, Math.round(128 + dx * 127)));
        data[i + 1] = Math.max(0, Math.min(255, Math.round(128 + dy * 127)));
        data[i + 2] = 128;
        data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return c.toDataURL('image/png');
  }

  function initLensFilters() {
    if (reducedTransparency) return;
    const clearMap = document.getElementById('lg-map-clear');
    const softMap = document.getElementById('lg-map-soft');
    if (clearMap) {
      clearMap.setAttribute('href', buildSquircleLensDataUrl(180, 72, 34, 0.90));
    }
    if (softMap) {
      softMap.setAttribute('href', buildSquircleLensDataUrl(180, 40, 26, 0.68));
    }
  }

  let rafPending = false;
  let lastX = 0;
  let lastY = 0;

  function updateSpecularTracking() {
    rafPending = false;
    const els = document.querySelectorAll('.glass-clear, .clipboard-pill, .mini-queue, .toast, .preset-pill, .tool-btn');
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const mx = Math.max(-25, Math.min(125, ((lastX - r.left) / r.width) * 100));
      const my = Math.max(-25, Math.min(125, ((lastY - r.top) / r.height) * 100));
      const deg = Math.round((Math.atan2(lastY - cy, lastX - cx) * 180) / Math.PI + 90);
      el.style.setProperty('--mx', `${mx.toFixed(1)}%`);
      el.style.setProperty('--my', `${my.toFixed(1)}%`);
      el.style.setProperty('--rim-angle', `${deg}deg`);
    }
  }

  function initPointerTracking() {
    if (reducedMotion || reducedTransparency) return;
    window.addEventListener('pointermove', (e) => {
      lastX = e.clientX;
      lastY = e.clientY;
      if (!rafPending) {
        rafPending = true;
        requestAnimationFrame(updateSpecularTracking);
      }
    }, { passive: true });
  }

  function refresh() {
    initLensFilters();
    const els = document.querySelectorAll('.glass-clear, .clipboard-pill, .mini-queue, .toast, .preset-pill, .tool-btn');
    for (const el of els) {
      el.classList.add('is-refracting');
    }
  }

  window.LiquidGlassRefract = { refresh };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      refresh();
      initPointerTracking();
    });
  } else {
    refresh();
    initPointerTracking();
  }
})();
