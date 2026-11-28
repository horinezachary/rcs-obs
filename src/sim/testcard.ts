// Test-card pictures for the simulator's GetSourceScreenshot: a PNG per scene with its name written on it
// and a bar that moves with the clock, so a view that refreshes pictures can be seen doing it.

import { deflateSync } from 'node:zlib';

const FONT: Record<string, string> = {
  A: '01110100011000111111100011000110001', B: '11110100011000111110100011000111110', C: '01110100011000010000100001000101110',
  D: '11110100011000110001100011000111110', E: '11111100001000011110100001000011111', F: '11111100001000011110100001000010000',
  G: '01110100011000010111100011000101111', H: '10001100011000111111100011000110001', I: '01110001000010000100001000010001110',
  J: '00111000100001000010000101001001100', K: '10001100101010011000101001001010001', L: '10000100001000010000100001000011111',
  M: '10001110111010110101100011000110001', N: '10001100011100110101100111000110001', O: '01110100011000110001100011000101110',
  P: '11110100011000111110100001000010000', Q: '01110100011000110001101011001001101', R: '11110100011000111110101001001010001',
  S: '01111100001000001110000010000111110', T: '11111001000010000100001000010000100', U: '10001100011000110001100011000101110',
  V: '10001100011000110001100010101000100', W: '10001100011000110101101011010101010', X: '10001100010101000100010101000110001',
  Y: '10001100010101000100001000010000100', Z: '11111000010001000100010001000011111', '0': '01110100011001110101110011000101110',
  '1': '00100011000010000100001000010001110', '2': '01110100010000100010001000100011111', '3': '11111000100010000010000011000101110',
  '4': '00010001100101010010111110001000010', '5': '11111100001111000001000011000101110', '6': '00110010001000011110100011000101110',
  '7': '11111000010001000100010000100001000', '8': '01110100011000101110100011000101110', '9': '01110100011000101111000010001001100',
  '-': '00000000000000011111000000000000000', ':': '00000011000110000000011000110000000', '.': '00000000000000000000000000110001100',
  '/': '00001000010001000100010001000010000', ' ': '00000000000000000000000000000000000'
};

type RGB = [number, number, number];

class Canvas {
  readonly px: Buffer;
  constructor(
    readonly w: number,
    readonly h: number
  ) {
    this.px = Buffer.alloc(w * h * 3);
  }
  rect(x: number, y: number, w: number, h: number, c: RGB): void {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.w, Math.round(x + w));
    const y1 = Math.min(this.h, Math.round(y + h));
    for (let yy = y0; yy < y1; yy++)
      for (let xx = x0; xx < x1; xx++) {
        const i = (yy * this.w + xx) * 3;
        this.px[i] = c[0];
        this.px[i + 1] = c[1];
        this.px[i + 2] = c[2];
      }
  }
  disc(cx: number, cy: number, r: number, c: RGB): void {
    for (let y = Math.floor(cy - r); y <= cy + r; y++)
      for (let x = Math.floor(cx - r); x <= cx + r; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) this.rect(x, y, 1, 1, c);
  }
  text(s: string, x: number, y: number, scale: number, c: RGB): void {
    let cx = x;
    for (const ch of s.toUpperCase()) {
      const g = FONT[ch] ?? FONT[' '];
      for (let i = 0; i < 35; i++) if (g[i] === '1') this.rect(cx + (i % 5) * scale, y + Math.floor(i / 5) * scale, scale, scale, c);
      cx += 6 * scale;
    }
  }
}

function hue(h: number, s = 0.55, l = 0.42): RGB {
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(c: Canvas): Buffer {
  const raw = Buffer.alloc((c.w * 3 + 1) * c.h);
  for (let y = 0; y < c.h; y++) c.px.copy(raw, y * (c.w * 3 + 1) + 1, y * c.w * 3, (y + 1) * c.w * 3);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(c.w, 0);
  ihdr.writeUInt32BE(c.h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const BARS: RGB[] = [[192, 192, 192], [192, 192, 0], [0, 192, 192], [0, 192, 0], [192, 0, 192], [192, 0, 0], [0, 0, 192]];

/** A test card for scene number `index` called `name`, as a PNG data: URL. */
export function testCard(name: string, index: number, width: number, height: number, now = Date.now()): string {
  const w = Math.max(16, Math.min(1920, Math.round(width)));
  const h = Math.max(9, Math.min(1080, Math.round(height)));
  const c = new Canvas(w, h);
  const style = index % 4;
  const tint = hue((index * 67) % 360);
  if (style === 0) {
    BARS.forEach((b, i) => c.rect((i * w) / 7, 0, w / 7 + 1, h * 0.72, b));
    c.rect(0, h * 0.72, w, h * 0.28, [24, 24, 28]);
  } else if (style === 1) {
    for (let y = 0; y < h; y++) c.rect(0, y, w, 1, tint.map((v) => Math.round(v * (0.5 + (0.7 * y) / h))) as RGB);
    c.disc(w * 0.5, h * 0.45, h * 0.16, [232, 200, 170]);
    c.rect(w * 0.36, h * 0.62, w * 0.28, h * 0.4, [40, 44, 60]);
  } else if (style === 2) {
    c.rect(0, 0, w, h, [236, 236, 230]);
    c.rect(w * 0.08, h * 0.12, w * 0.5, h * 0.09, tint);
    for (let i = 0; i < 4; i++) c.rect(w * 0.08, h * (0.3 + i * 0.1), w * (0.7 - i * 0.1), h * 0.04, [150, 150, 150]);
  } else {
    c.rect(0, 0, w, h, [18, 20, 26]);
    c.disc(w * 0.82, h * 0.3, h * 0.12, tint);
  }
  const scale = Math.max(1, Math.floor(h / 60));
  const label = name.slice(0, Math.floor((w * 0.9) / (6 * scale)));
  const lw = label.length * 6 * scale + scale * 3;
  c.rect(scale * 2, h - scale * 13, lw, scale * 10, [0, 0, 0]);
  c.text(label, scale * 4, h - scale * 11.5, scale, [255, 255, 255]);
  // A bar that crosses the picture every 4 seconds.
  const p = (now % 4000) / 4000;
  c.rect(0, h - scale * 2, w * p, scale * 2, [255, 255, 255]);
  return `data:image/png;base64,${png(c).toString('base64')}`;
}
