// Draws the simulator's clip thumbnails: a small PNG per clip, its own colour with moving bars, so each clip
// in the grid looks different. No image library needed.

import { crc32, deflateSync } from 'node:zlib';

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

function hsl(h: number, s: number, l: number): [number, number, number] {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}

/** A width × height PNG: hue in degrees, seed varies the pattern. */
export function thumbnail(hue: number, seed: number, width = 160, height = 90): Buffer {
  const [r, g, b] = hsl(hue, 0.65, 0.42);
  const [r2, g2, b2] = hsl((hue + 40) % 360, 0.75, 0.62);
  const rows: Buffer[] = [];
  const kind = seed % 3;
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) {
      let on: boolean;
      if (kind === 0) on = ((x + y + seed * 7) >> 4) % 2 === 0; // diagonal bars
      else if (kind === 1) on = Math.hypot(x - width / 2, y - height / 2) % 22 < 9; // rings
      else on = ((x >> 3) + (y >> 3) + seed) % 3 === 0; // dots
      const shade = 0.6 + 0.4 * (y / height);
      const o = 1 + x * 3;
      row[o] = Math.round((on ? r2 : r) * shade);
      row[o + 1] = Math.round((on ? g2 : g) * shade);
      row[o + 2] = Math.round((on ? b2 : b) * shade);
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0))
  ]);
}
