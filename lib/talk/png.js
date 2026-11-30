/**
 * A small PNG codec for the persona build step, in plain Node (zlib), so
 * the build runs on a host without an image library.
 *
 *   decodePng(buffer)            8-bit grey, grey+alpha, RGB, RGBA or palette,
 *                                not interlaced → { width, height, data: RGBA }
 *   scaleImage(image, w, h)      area averaging over premultiplied alpha
 *   cropImage(image, x, y, w, h) a rectangle of the image
 *   contentBox(image)            the smallest rectangle holding every visible pixel
 *   encodePng(image)             RGBA, a filter chosen per row, deflate level 9
 *
 * Premultiplying matters for stickers: the colour of a fully transparent
 * pixel is arbitrary (often white or black), and averaging it as-is would
 * draw a light or dark fringe round the figure.
 */

'use strict';

const zlib = require('zlib');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 4096 * 4096;
const CHANNELS = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngError(message) {
  return Object.assign(new Error(message), { code: 'PNG_UNSUPPORTED' });
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Undoes one row's filter in place; `prev` is the previous unfiltered row (zeros for the first). */
function unfilterRow(type, row, prev, bpp) {
  for (let i = 0; i < row.length; i += 1) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev[i];
    const upLeft = i >= bpp ? prev[i - bpp] : 0;
    let add;
    switch (type) {
      case 0: add = 0; break;
      case 1: add = left; break;
      case 2: add = up; break;
      case 3: add = (left + up) >> 1; break;
      case 4: add = paeth(left, up, upLeft); break;
      default: throw pngError(`unknown PNG filter type ${type}`);
    }
    row[i] = (row[i] + add) & 0xff;
  }
}

/** Filters one row with `type` into `out`. */
function filterRow(type, row, prev, bpp, out) {
  for (let i = 0; i < row.length; i += 1) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev[i];
    const upLeft = i >= bpp ? prev[i - bpp] : 0;
    let sub;
    switch (type) {
      case 0: sub = 0; break;
      case 1: sub = left; break;
      case 2: sub = up; break;
      case 3: sub = (left + up) >> 1; break;
      default: sub = paeth(left, up, upLeft);
    }
    out[i] = (row[i] - sub) & 0xff;
  }
}

function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw pngError('not a PNG file');
  let header = null;
  let palette = null;
  let paletteAlpha = null;
  let colorKey = null;
  const idat = [];
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const end = pos + 8 + length;
    if (end + 4 > buf.length) throw pngError(`truncated ${type} chunk`);
    const data = buf.subarray(pos + 8, end);
    if (crc32(buf.subarray(pos + 4, end)) !== buf.readUInt32BE(end)) throw pngError(`bad CRC in ${type} chunk`);
    if (type === 'IHDR') {
      if (data.length < 13) throw pngError(`IHDR chunk is ${data.length} bytes, not 13`);
      header = {
        width: data.readUInt32BE(0), height: data.readUInt32BE(4),
        bitDepth: data[8], colorType: data[9], interlace: data[12],
      };
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      if (header?.colorType === 3) paletteAlpha = data;
      else if (header?.colorType === 0) colorKey = [data.readUInt16BE(0)];
      else if (header?.colorType === 2) colorKey = [data.readUInt16BE(0), data.readUInt16BE(2), data.readUInt16BE(4)];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos = end + 4;
  }
  if (!header) throw pngError('no IHDR chunk');
  const { width, height, bitDepth, colorType, interlace } = header;
  if (bitDepth !== 8) throw pngError(`bit depth ${bitDepth} is not supported (8 only)`);
  if (interlace !== 0) throw pngError('interlaced PNGs are not supported');
  const channels = CHANNELS[colorType];
  if (!channels) throw pngError(`colour type ${colorType} is not supported`);
  if (colorType === 3 && !palette) throw pngError('palette PNG without a PLTE chunk');
  if (!width || !height || width * height > MAX_PIXELS) throw pngError(`size ${width}×${height} is out of range`);

  const stride = width * channels;
  const expected = height * (stride + 1);
  // Inflate no further than the image can need, so a small file cannot
  // expand into gigabytes.
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  } catch (err) {
    if (err.code === 'ERR_BUFFER_TOO_LARGE') throw pngError('the file has more image data than its size');
    throw pngError(`image data does not inflate: ${err.message}`);
  }
  if (raw.length < expected) throw pngError('image data is shorter than its size');
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1);
    const row = Uint8Array.from(raw.subarray(start + 1, start + 1 + stride));
    unfilterRow(raw[start], row, prev, channels);
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      const p = x * channels;
      let r; let g; let b; let a = 255;
      if (colorType === 6) { r = row[p]; g = row[p + 1]; b = row[p + 2]; a = row[p + 3]; }
      else if (colorType === 2) {
        r = row[p]; g = row[p + 1]; b = row[p + 2];
        if (colorKey && r === colorKey[0] && g === colorKey[1] && b === colorKey[2]) a = 0;
      } else if (colorType === 4) { r = g = b = row[p]; a = row[p + 1]; }
      else if (colorType === 0) { r = g = b = row[p]; if (colorKey && r === colorKey[0]) a = 0; }
      else {
        const i = row[p];
        if (i * 3 + 2 >= palette.length) throw pngError(`palette index ${i} is out of range`);
        r = palette[i * 3]; g = palette[i * 3 + 1]; b = palette[i * 3 + 2];
        a = paletteAlpha && i < paletteAlpha.length ? paletteAlpha[i] : 255;
      }
      out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
    }
    prev = row;
  }
  return { width, height, data: out };
}

// For each output position along one axis: the source positions it covers
// and how much of each (weights sum to 1).
function spans(src, dst) {
  const scale = src / dst;
  const out = [];
  for (let i = 0; i < dst; i += 1) {
    const from = i * scale;
    const to = Math.min(src, (i + 1) * scale);
    const parts = [];
    for (let s = Math.floor(from); s < to; s += 1) {
      const w = Math.min(s + 1, to) - Math.max(s, from);
      if (w > 0) parts.push([s, w / (to - from)]);
    }
    out.push(parts);
  }
  return out;
}

/** Scales an RGBA image down (or keeps its size) to `w`×`h`. */
function scaleImage({ width, height, data }, w, h) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) throw pngError('target size must be positive integers');
  if (w > width || h > height) throw pngError('scaling up is not supported');
  // Premultiplied RGBA as floats.
  const pre = new Float32Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const a = data[i * 4 + 3] / 255;
    pre[i * 4] = data[i * 4] * a;
    pre[i * 4 + 1] = data[i * 4 + 1] * a;
    pre[i * 4 + 2] = data[i * 4 + 2] * a;
    pre[i * 4 + 3] = data[i * 4 + 3];
  }
  const xs = spans(width, w);
  const tmp = new Float32Array(w * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const o = (y * w + x) * 4;
      for (const [sx, wt] of xs[x]) {
        const s = (y * width + sx) * 4;
        tmp[o] += pre[s] * wt; tmp[o + 1] += pre[s + 1] * wt; tmp[o + 2] += pre[s + 2] * wt; tmp[o + 3] += pre[s + 3] * wt;
      }
    }
  }
  const ys = spans(height, h);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (const [sy, wt] of ys[y]) {
        const s = (sy * w + x) * 4;
        r += tmp[s] * wt; g += tmp[s + 1] * wt; b += tmp[s + 2] * wt; a += tmp[s + 3] * wt;
      }
      const o = (y * w + x) * 4;
      const alpha = Math.round(a);
      out[o + 3] = Math.min(255, Math.max(0, alpha));
      if (a > 0) {
        const k = 255 / a;
        out[o] = Math.min(255, Math.max(0, Math.round(r * k)));
        out[o + 1] = Math.min(255, Math.max(0, Math.round(g * k)));
        out[o + 2] = Math.min(255, Math.max(0, Math.round(b * k)));
      }
    }
  }
  return { width: w, height: h, data: out };
}

/** Copies the w×h rectangle whose top left corner is (x, y). */
function cropImage({ width, height, data }, x, y, w, h) {
  if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w < 1 || h < 1 || x + w > width || y + h > height) {
    throw pngError('the crop is outside the image');
  }
  const out = new Uint8Array(w * h * 4);
  for (let row = 0; row < h; row += 1) {
    const from = ((y + row) * width + x) * 4;
    out.set(data.subarray(from, from + w * 4), row * w * 4);
  }
  return { width: w, height: h, data: out };
}

/** The smallest rectangle holding every pixel with alpha above `minAlpha`, or null. */
function contentBox({ width, height, data }, minAlpha = 8) {
  let x0 = width; let y0 = height; let x1 = -1; let y1 = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] > minAlpha) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** Encodes RGBA as a PNG, picking per row the filter with the smallest sum of signed bytes. */
function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  const candidate = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    let bestType = 0;
    let bestScore = Infinity;
    for (let type = 0; type <= 4; type += 1) {
      filterRow(type, row, prev, 4, candidate);
      let score = 0;
      for (let i = 0; i < stride; i += 1) score += candidate[i] < 128 ? candidate[i] : 256 - candidate[i];
      if (score < bestScore) { bestScore = score; bestType = type; best.set(candidate); }
    }
    raw[y * (stride + 1)] = bestType;
    raw.set(best, y * (stride + 1) + 1);
    prev = row;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { decodePng, encodePng, scaleImage, cropImage, contentBox };
