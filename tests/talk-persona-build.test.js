'use strict';

// The persona build turns the bot's stickers into the images the call
// screen shows. It runs on the VPS with nothing but Node, so it carries its
// own PNG codec; these tests hold that codec to an independent encoder
// (fixtures written by ImageMagick, with ImageMagick's own pixel dump as the
// expected result) and check the scaling does not draw a fringe round a
// sticker's transparent edge.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { decodePng, encodePng, scaleImage } = require('../lib/talk/png');
const { loadPersona } = require('../lib/talk/persona');
const { main, parseArgs } = require('../scripts/talk-persona-build');

// Written by ImageMagick 7: `magick … -define png:color-type=<n>`, and the
// expected RGBA from `magick <file> -depth 8 rgba:-`.
const FIXTURES = {
  palette: { png: 'iVBORw0KGgoAAAANSUhEUgAAAAUAAAAECAMAAABx7QVyAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAPUExURf////8AAACA/wrIHvr6+mV/kJwAAAABdFJOUwBA5thmAAAAAWJLR0QAiAUdSAAAAAd0SU1FB+oLHQYDFezV540AAAAldEVYdGRhdGU6Y3JlYXRlADIwMjYtMTEtMjlUMDY6MDM6MjErMDA6MDBqL3FiAAAAJXRFWHRkYXRlOm1vZGlmeQAyMDI2LTExLTI5VDA2OjAzOjIxKzAwOjAwG3LJ3gAAACh0RVh0ZGF0ZTp0aW1lc3RhbXAAMjAyNi0xMS0yOVQwNjowMzoyMSswMDowMExn6AEAAAASSURBVAjXY2BkYgADZgZkwAIAAIwACz8Q7rsAAAAASUVORK5CYII=', rgba: '/wAA/wCA//////8A////AP///wD///8A////AArIHv////8A////AP///wD///8A////AP///wD///8A////AP///wD///8A////APr6+v8=', size: [5, 4] },
  greyAlpha: { png: 'iVBORw0KGgoAAAANSUhEUgAAAAYAAAADCAQAAAAaCLZwAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAACYktHRAD/h4/MvwAAAAd0SU1FB+oLHQYDFezV540AAAAldEVYdGRhdGU6Y3JlYXRlADIwMjYtMTEtMjlUMDY6MDM6MjErMDA6MDBqL3FiAAAAJXRFWHRkYXRlOm1vZGlmeQAyMDI2LTExLTI5VDA2OjAzOjIxKzAwOjAwG3LJ3gAAACh0RVh0ZGF0ZTp0aW1lc3RhbXAAMjAyNi0xMS0yOVQwNjowMzoyMSswMDowMExn6AEAAAAWSURBVAjXY2SYyQAHLA0INgPjfyQZADXnAriXXXmJAAAAAElFTkSuQmCC', rgba: 'AAAAmQAAAJkAAACZAAAAmQAAAJkAAACZgICAmYCAgJmAgICZgICAmYCAgJmAgICZ////mf///5n///+Z////mf///5n///+Z', size: [6, 3] },
  rgb: { png: 'iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFCAIAAAAG+GGPAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRAD/AP8A/6C9p5MAAAAHdElNRQfqCx0GAxXs1eeNAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTExLTI5VDA2OjAzOjIxKzAwOjAwai9xYgAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0xMS0yOVQwNjowMzoyMSswMDowMBtyyd4AAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMTEtMjlUMDY6MDM6MjErMDA6MDBMZ+gBAAAAeUlEQVQI1wFuAJH/AYOxkOHyBU4+PBzG7/jX3cvK6/sE5QTQ9xQDIsa52ORAq+EM2yzzBwQJCAMEBBvu9LX15+HYIxdDMgjQIvYizM/xBAH08SAeByrcGRMptRfj/R7Q0OIP9gLAAerx8hP2AQYjzOTs+u3IFQxABuomsTdNycMDBAAAAABJRU5ErkJggg==', rgba: 'g7GQ/2Sjlf+y4dH/zqfA/8Z+nf+RSIj/jExt/1OopP9WxWr/a7l5/6tSWv+3LYb/hDSK/408cP9Xw5L/S3pf/z1bQv+OaYX/wFpW/6ZQeP9yH2H/WLeD/2uYZv+VVlv/qJI6/9d1N//eRSb/iC4c/xi4bf9cinn/i1dh/8teHv/DbyT/ploy/8g0Bv8=', size: [7, 5] },
};
const INTERLACED = 'iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFCAMAAAHJQzZ8AAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAABsUExURYOxkGSjlbLh0c6nwMZ+nZFIiIxMbVOopFbFamu5eatSWrcthoQ0io08cFfDkkt6Xz1bQo5phcBaVqZQeHIfYVi3g2uYZpVWW6iSOtd1N95FJoguHBi4bVyKeYtXYcteHsNvJKZaMsg0Bv///8nU0P0AAAABYktHRCMqYmw6AAAAB3RJTUUH6gsdBgMV7NXnjQAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0xMS0yOVQwNjowMzoyMSswMDowMGovcWIAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMTEtMjlUMDY6MDM6MjErMDA6MDAbcsneAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTExLTI5VDA2OjAzOjIxKzAwOjAwTGfoAQAAADVJREFUCNcFwQkCQCAAAMF1FYmihJD0/0eaAVruTC1IhdmunqrpMIvjeT9kP6hRT2xhP854/S2oAlQe1Ge3AAAAAElFTkSuQmCC';
const DEEP = 'iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFEAIAAABWaL3MAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRP///////wlY99wAAAAHdElNRQfqCx0GAxyVCV8pAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTExLTI5VDA2OjAzOjIxKzAwOjAwai9xYgAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0xMS0yOVQwNjowMzoyMSswMDowMBtyyd4AAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMTEtMjlUMDY6MDM6MjgrMDA6MDDZ/63SAAAA30lEQVQI1wXBPQuCQBgAYC7f1EBo0JAoJM6paGqWENz7U/6B/kdTg0Nbk0QK3pZQDVeKYF+cH1ckQc+DXHe9Xi4pLYp2e7GYzy1rOPT91+vzORzO5yDY72+3pgFIUyDk/dY0QcDY9zebOE4S216tKFWU43E6LUtJAuh0ZFkQAGAweD6ryvPqOssojWPT1HXHmc1kmRCMOcc4DKOIMUCoqhgbjQxDkiaT06nfV9Xx2PN0/Xr9/QyDEEIul26X89Z2i1CeM1YUqso5QqJommGYJPf79/t47Ha9nqLYtijm+R93ym6KDlcLEAAAAABJRU5ErkJggg==';
const buf = (b64) => Buffer.from(b64, 'base64');

describe('PNG codec', () => {
  test('decodes palette (with transparency), grey+alpha and RGB files exactly as ImageMagick reads them', () => {
    for (const [name, fx] of Object.entries(FIXTURES)) {
      const image = decodePng(buf(fx.png));
      assert.deepEqual([image.width, image.height], fx.size, name);
      assert.deepEqual(Buffer.from(image.data), buf(fx.rgba), name);
    }
  });

  test('refuses what it cannot read, with the reason', () => {
    assert.throws(() => decodePng(buf(INTERLACED)), /interlaced PNGs are not supported/);
    assert.throws(() => decodePng(buf(DEEP)), /bit depth 16 is not supported/);
    assert.throws(() => decodePng(Buffer.from('GIF89a')), /not a PNG file/);
    const corrupt = Buffer.from(buf(FIXTURES.rgb.png));
    corrupt[20] ^= 0xff; // inside IHDR, so its CRC no longer matches
    assert.throws(() => decodePng(corrupt), /bad CRC in IHDR chunk/);
  });

  // A PNG built chunk by chunk, for files no encoder would write.
  function craftPng(chunks) {
    const crcTable = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    });
    const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
    for (const [type, data] of chunks) {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(data.length, 0);
      head.write(type, 4, 'latin1');
      const tail = Buffer.alloc(4);
      tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0);
      parts.push(head, data, tail);
    }
    return Buffer.concat(parts);
  }
  const ihdr = (width, height) => {
    const b = Buffer.alloc(13);
    b.writeUInt32BE(width, 0);
    b.writeUInt32BE(height, 4);
    b[8] = 8; b[9] = 6;
    return b;
  };

  test('image data that inflates past the image size is refused before it fills memory', () => {
    // A 1×1 image needs 5 bytes; this IDAT inflates to 64 MB of zeros.
    const bomb = craftPng([['IHDR', ihdr(1, 1)], ['IDAT', require('node:zlib').deflateSync(Buffer.alloc(64 * 1024 * 1024))], ['IEND', Buffer.alloc(0)]]);
    assert.ok(bomb.length < 200 * 1024);
    assert.throws(() => decodePng(bomb), (err) => err.code === 'PNG_UNSUPPORTED' && /more image data than its size/.test(err.message));
  });

  test('a short IHDR is refused as unsupported, not a crash', () => {
    const short = craftPng([['IHDR', Buffer.alloc(8)], ['IEND', Buffer.alloc(0)]]);
    assert.throws(() => decodePng(short), (err) => err.code === 'PNG_UNSUPPORTED' && /IHDR chunk is 8 bytes/.test(err.message));
  });

  test('what it encodes decodes back to the same pixels', () => {
    const width = 13;
    const height = 9;
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 37 + (i >> 3) * 11) & 0xff;
    const png = encodePng({ width, height, data });
    const back = decodePng(png);
    assert.deepEqual([back.width, back.height], [width, height]);
    assert.deepEqual(Buffer.from(back.data), Buffer.from(data));
  });

  test('scaling averages areas over premultiplied alpha: no light fringe from transparent white pixels', () => {
    // Opaque red next to fully transparent white. A plain average would give
    // a pink half-transparent pixel; the right answer is red at half alpha.
    const image = { width: 2, height: 1, data: Uint8Array.from([255, 0, 0, 255, 255, 255, 255, 0]) };
    assert.deepEqual([...scaleImage(image, 1, 1).data], [255, 0, 0, 128]);
    // A 4×4 checkerboard of black and white halves to mid grey.
    const checker = new Uint8Array(64);
    for (let i = 0; i < 16; i += 1) {
      const v = ((i % 4) + Math.floor(i / 4)) % 2 ? 255 : 0;
      checker.set([v, v, v, 255], i * 4);
    }
    const half = scaleImage({ width: 4, height: 4, data: checker }, 2, 2);
    for (let i = 0; i < 4; i += 1) assert.deepEqual([...half.data.subarray(i * 4, i * 4 + 4)], [128, 128, 128, 255]);
    assert.throws(() => scaleImage(image, 4, 1), /scaling up is not supported/);
  });
});

describe('polygram-talk-persona', () => {
  function stickers(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-stickers-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sticker = (shade) => {
      const width = 40;
      const height = 60;
      const data = new Uint8Array(width * height * 4);
      for (let i = 0; i < width * height; i += 1) data.set(i % 7 ? [shade, 40, 200, 255] : [255, 255, 255, 0], i * 4);
      return encodePng({ width, height, data });
    };
    for (const [i, state] of ['happy', 'laughing', 'shocked', 'working', 'working-coffee'].entries()) {
      fs.writeFileSync(path.join(dir, `${state}.png`), sticker(i * 40));
    }
    fs.writeFileSync(path.join(dir, 'avatar.png'), sticker(250));
    return dir;
  }

  test('builds a persona the talk service accepts, scaled to the asked height', (t) => {
    const src = stickers(t);
    const out = path.join(src, 'persona');
    const lines = [];
    main(['--name', 'Shumabit', '--avatar', path.join(src, 'avatar.png'), '--stickers', src, '--out', out,
      '--working', path.join(src, 'working-coffee.png'), '--height', '30', '--avatar-size', '16'], { log: (l) => lines.push(l) });
    const persona = loadPersona(out);
    assert.equal(persona.name, 'Shumabit');
    const size = (name) => { const img = decodePng(fs.readFileSync(path.join(out, name))); return [img.width, img.height]; };
    assert.deepEqual(size('happy.png'), [20, 30]);
    // The avatar is shown in a circle: the centred square, its side --avatar-size.
    assert.deepEqual(size('avatar.png'), [16, 16]);
    const avatar = decodePng(fs.readFileSync(path.join(src, 'avatar.png')));
    const expected = scaleImage(avatar, 16, 24);
    assert.deepEqual(Buffer.from(decodePng(fs.readFileSync(path.join(out, 'avatar.png'))).data), Buffer.from(expected.data.subarray(4 * 16 * 4, 20 * 16 * 4)));
    // --working picked the coffee sticker, not working.png.
    assert.deepEqual(fs.readFileSync(path.join(out, 'working.png')), encodePng(scaleImage(decodePng(fs.readFileSync(path.join(src, 'working-coffee.png'))), 20, 30)));
    assert.equal(persona.manifest.images.neutral, persona.manifest.images.happy);
    assert.match(lines.at(-1), /Set POLYGRAM_TALK_PERSONA_DIR=.*persona for polygram-talk/);
  });

  test('a sticker is trimmed to its figure, so the page can centre and fit the figure itself', (t) => {
    // Bot stickers carry wide transparent margins (Shumabit's figures fill
    // 63–79% of the height, off centre). The build keeps the figure and a
    // 2% margin for its outline, then fits it within --height on its longer side.
    const src = stickers(t);
    const figure = (width, height, box) => {
      const data = new Uint8Array(width * height * 4);
      for (let y = box.y; y < box.y + box.h; y += 1) for (let x = box.x; x < box.x + box.w; x += 1) data.set([200, 40, 40, 255], (y * width + x) * 4);
      return encodePng({ width, height, data });
    };
    fs.writeFileSync(path.join(src, 'happy.png'), figure(100, 150, { x: 30, y: 20, w: 40, h: 80 }));
    fs.writeFileSync(path.join(src, 'shocked.png'), figure(150, 150, { x: 10, y: 60, w: 120, h: 60 }));
    const out = path.join(src, 'persona');
    main(['--name', 'S', '--avatar', path.join(src, 'avatar.png'), '--stickers', src, '--out', out, '--height', '42'], { log() {} });
    const size = (name) => { const img = decodePng(fs.readFileSync(path.join(out, name))); return [img.width, img.height]; };
    // 40×80 plus 2 px round it (2% of 80) is 44×84, fitted to 42 tall.
    assert.deepEqual(size('happy.png'), [22, 42]);
    // A wide figure fits on its width: 124×64 → 42×22.
    assert.deepEqual(size('shocked.png'), [42, 22]);
  });

  test('by default a figure is 640 px on its longer side, sharp on the stage on 3x screens', () => {
    // Shumabit's trimmed figures come out at 0.5–0.75 MB as PNG, under the
    // 1 MiB cap the service enforces (the build refuses a larger file); at
    // 768 a square figure reached 1023 KB.
    assert.equal(parseArgs(['--name', 'S', '--avatar', 'a.png', '--out', 'o']).height, 640);
  });

  test('a missing state or an unreadable sticker stops the build with the reason', (t) => {
    const src = stickers(t);
    fs.rmSync(path.join(src, 'shocked.png'));
    const base = ['--name', 'S', '--avatar', path.join(src, 'avatar.png'), '--stickers', src, '--out', path.join(src, 'out')];
    assert.throws(() => main(base, { log() {} }), /No shocked image: pass --shocked <png> or put shocked\.png in --stickers/);
    fs.writeFileSync(path.join(src, 'shocked.png'), buf(INTERLACED));
    assert.throws(() => main(base, { log() {} }), /shocked\.png: interlaced PNGs are not supported \(convert it to an 8-bit, non-interlaced PNG first\)/);
    assert.throws(() => main(['--name', 'S'], { log() {} }), /--avatar is required/);
    // A path given on its own is meant: a typo must not silently fall back.
    fs.writeFileSync(path.join(src, 'shocked.png'), fs.readFileSync(path.join(src, 'happy.png')));
    const missing = path.join(src, 'nuetral.png');
    assert.throws(() => main([...base, '--neutral', missing], { log() {} }), new RegExp(`--neutral ${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} does not exist`));
    assert.throws(() => main([...base, '--working', missing], { log() {} }), /--working .* does not exist/);
    assert.throws(() => main(['--name', 'S', '--avatar', missing, '--stickers', src, '--out', path.join(src, 'out')], { log() {} }), /--avatar .* does not exist/);
    assert.throws(() => main([...base, '--height', '5'], { log() {} }), /--height must be a whole number of pixels from 16 to 2048/);
  });
});
