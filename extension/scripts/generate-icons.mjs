import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, "../public/icons");
const SIZES = [16, 32, 48, 128];

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter: None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", compressed),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function sampleIcon(u, v) {
  // Normalized coordinates in [-1, 1]
  const x = u * 2 - 1;
  const y = v * 2 - 1;

  // Rounded-square background mask
  const rx = 0.22;
  const box = 0.92;
  const qx = Math.max(Math.abs(x) - (box - rx), 0);
  const qy = Math.max(Math.abs(y) - (box - rx), 0);
  const bgDist = Math.hypot(qx, qy) - rx;
  if (bgDist > 0) {
    return [0, 0, 0, 0];
  }

  // Dark slate gradient background
  const t = (x + y + 2) * 0.25;
  let r = 15 + t * 8;
  let g = 23 + t * 14;
  let b = 42 + t * 24;

  // Subtle inner border
  if (bgDist > -0.055) {
    r = 56;
    g = 189;
    b = 248;
  }

  // Outer geometric ring (browser aperture)
  const rad = Math.hypot(x, y);
  if (rad >= 0.42 && rad <= 0.61) {
    // Small top-right notch for directional control motif
    const inNotch = x > 0.18 && y < -0.18 && Math.abs(x + y) < 0.12;
    if (!inNotch) {
      r = 56;
      g = 189;
      b = 248;
    }
  }

  // Crisp center diamond node
  const manhattan = Math.abs(x) + Math.abs(y);
  if (manhattan <= 0.28) {
    r = 224;
    g = 242;
    b = 254;
  } else if (manhattan <= 0.34) {
    r = 14;
    g = 165;
    b = 233;
  }

  return [r, g, b, 255];
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = 4;
  const inv = 1 / (size * samples);
  const total = samples * samples;

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (px * samples + sx + 0.5) * inv;
          const v = (py * samples + sy + 0.5) * inv;
          const s = sampleIcon(u, v);
          r += s[0] * (s[3] / 255);
          g += s[1] * (s[3] / 255);
          b += s[2] * (s[3] / 255);
          a += s[3];
        }
      }
      const alpha = a / total;
      const idx = (py * size + px) * 4;
      if (alpha > 0) {
        const invA = 255 / a;
        rgba[idx] = Math.min(255, Math.round(r * invA));
        rgba[idx + 1] = Math.min(255, Math.round(g * invA));
        rgba[idx + 2] = Math.min(255, Math.round(b * invA));
        rgba[idx + 3] = Math.min(255, Math.round(alpha));
      }
    }
  }
  return encodePng(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const outPath = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(outPath, renderIcon(size));
}
console.log(`Generated ${SIZES.length} icons in ${OUT_DIR}`);
