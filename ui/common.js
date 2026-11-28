// Shared by the panel UI (ui/) and the web view (web/): the same file in both folders (a test keeps them
// identical), loaded as a classic script because sandboxed frames can't import a sibling module.
(() => {
  /** The last picture of each scene, per computer, as the backend sends them. */
  const pictures = new Map();
  function setPicture(m) {
    let c = pictures.get(m.computer);
    if (!c) pictures.set(m.computer, (c = new Map()));
    c.set(m.scene, m.data);
  }
  const picture = (computer, scene) => pictures.get(computer)?.get(scene) ?? '';

  function el(tag, attrs = {}, text) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === true) e.setAttribute(k, '');
      else if (v !== false && v != null) e.setAttribute(k, String(v));
    }
    if (text != null) e.textContent = text;
    return e;
  }

  const clock = (tc) => (tc || '00:00:00').slice(0, 8);
  const kbps = (k) => (k >= 1000 ? `${(k / 1000).toFixed(1)} Mb/s` : `${Math.round(k)} kb/s`);
  function bytes(b) {
    if (!(b > 0)) return '0 MB';
    if (b >= 1e9) return `${(b / 1e9).toFixed(2)} GB`;
    return `${Math.round(b / 1e6)} MB`;
  }
  const disk = (mb) => (mb >= 1000 ? `${(mb / 1000).toFixed(mb >= 100000 ? 0 : 1)} GB` : `${Math.round(mb)} MB`);
  const pct = (n, of) => (of > 0 ? `${((100 * n) / of).toFixed(n && (100 * n) / of < 0.1 ? 2 : 1)}%` : '0%');

  /** Where a dB level sits on a meter from -60 to 0. */
  const meterPos = (db) => Math.max(0, Math.min(1, (db + 60) / 60));

  /**
   * The stream's last minutes on a canvas: bitrate as a line, dropped (red) and lagged (amber) frames as
   * bars from the bottom. Colours come from the theme variables.
   */
  function drawChart(canvas, h) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const ht = canvas.clientHeight;
    if (!w || !ht) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(ht * dpr);
    const g = canvas.getContext('2d');
    g.scale(dpr, dpr);
    const css = getComputedStyle(document.documentElement);
    const v = (n, d) => css.getPropertyValue(n).trim() || d;
    g.clearRect(0, 0, w, ht);
    const n = Math.max(2, 120);
    const k = h?.kbps ?? [];
    const top = Math.max(1000, ...k) * 1.15;
    const x = (i, len) => w - ((len - 1 - i) * w) / (n - 1);
    g.strokeStyle = v('--rcs-border', '#333');
    g.lineWidth = 1;
    for (const f of [0.25, 0.5, 0.75]) {
      g.beginPath();
      g.moveTo(0, Math.round(ht * f) + 0.5);
      g.lineTo(w, Math.round(ht * f) + 0.5);
      g.stroke();
    }
    const drops = h?.dropped ?? [];
    const lags = h?.lagged ?? [];
    const bw = Math.max(2, w / n - 1);
    const barMax = Math.max(10, ...drops, ...lags);
    for (let i = 0; i < drops.length; i++) {
      const d = drops[i];
      const l = lags[i] ?? 0;
      if (l) {
        g.fillStyle = v('--rcs-warn', '#d9a400');
        const bh = Math.max(3, (l / barMax) * ht * 0.45);
        g.fillRect(x(i, drops.length) - bw, ht - bh, bw, bh);
      }
      if (d) {
        g.fillStyle = v('--rcs-error', '#e5484d');
        const bh = Math.max(3, (d / barMax) * ht * 0.45);
        g.fillRect(x(i, drops.length) - bw, ht - bh, bw, bh);
      }
    }
    if (k.length > 1) {
      g.strokeStyle = v('--rcs-accent', '#7c8cff');
      g.lineWidth = 2;
      g.beginPath();
      k.forEach((val, i) => {
        const px = x(i, k.length);
        const py = ht - 2 - (val / top) * (ht - 6);
        if (i) g.lineTo(px, py);
        else g.moveTo(px, py);
      });
      g.stroke();
    }
    g.fillStyle = v('--rcs-muted', '#999');
    g.font = `12px ${v('--rcs-mono', 'monospace')}`;
    g.fillText(kbps(top), 4, 14);
  }

  window.ObsCommon = { setPicture, picture, el, clock, kbps, bytes, disk, pct, meterPos, drawChart };
})();
