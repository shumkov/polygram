#!/usr/bin/env node
/**
 * polygram-talk-persona — build the persona directory polygram-talk serves
 * (POLYGRAM_TALK_PERSONA_DIR) from a bot's stickers and avatar.
 *
 *   polygram-talk-persona --name <name> --avatar <png> --stickers <dir> --out <dir>
 *        [--happy <png>] [--laughing <png>] [--shocked <png>] [--working <png>]
 *        [--neutral <png>] [--height 640] [--avatar-size 96]
 *
 * Each state image is <stickers>/<state>.png unless given on its own;
 * neutral is optional (the page falls back to happy). Each image is trimmed
 * to its figure (the transparent margin round it cut, 2% kept for the
 * outline) and scaled down to fit --height pixels on its longer side; the
 * avatar, shown in a circle, becomes the centred square of side
 * --avatar-size. Alpha is kept, and
 * written as PNG with a built-in codec (lib/talk/png.js), so the build needs
 * nothing but Node. The result is checked with the service's own validator
 * (lib/talk/persona.js) before the command reports success.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { decodePng, encodePng, scaleImage, cropImage, contentBox } = require('../lib/talk/png');
const { loadPersona, REQUIRED_STATES, MAX_IMAGE_BYTES, MANIFEST_NAME } = require('../lib/talk/persona');

// A figure trimmed to 640 px on its longer side stays sharp on the stage on
// 3x screens (shown about 245 CSS px wide), and its PNG is about 0.5–0.75 MB,
// under the 1 MiB per-image cap; at 768 a square figure reaches the cap.
const DEFAULT_HEIGHT = 640;
const DEFAULT_AVATAR_SIZE = 96;
const OPTIONAL_STATES = ['neutral'];

function parseArgs(argv) {
  const args = { height: DEFAULT_HEIGHT, avatarSize: DEFAULT_AVATAR_SIZE, states: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    i += 1;
    const state = flag.slice(2);
    if (flag === '--name') args.name = value;
    else if (flag === '--avatar') args.avatar = value;
    else if (flag === '--stickers') args.stickers = value;
    else if (flag === '--out') args.out = value;
    else if (flag === '--height') args.height = Number(value);
    else if (flag === '--avatar-size') args.avatarSize = Number(value);
    else if ([...REQUIRED_STATES, ...OPTIONAL_STATES].includes(state)) args.states[state] = value;
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (!args.name) throw new Error('--name is required');
  if (!args.avatar) throw new Error('--avatar is required');
  if (!args.out) throw new Error('--out is required');
  for (const [flag, n] of [['--height', args.height], ['--avatar-size', args.avatarSize]]) {
    if (!Number.isInteger(n) || n < 16 || n > 2048) throw new Error(`${flag} must be a whole number of pixels from 16 to 2048`);
  }
  return args;
}

// A path given on its own must exist: a typo must not fall back to the
// sticker directory or, for neutral, to nothing.
function sources(args) {
  if (!fs.existsSync(args.avatar)) throw new Error(`--avatar ${args.avatar} does not exist`);
  const out = {};
  for (const state of [...REQUIRED_STATES, ...OPTIONAL_STATES]) {
    const given = args.states[state];
    if (given) {
      if (!fs.existsSync(given)) throw new Error(`--${state} ${given} does not exist`);
      out[state] = given;
      continue;
    }
    const inStickers = args.stickers ? path.join(args.stickers, `${state}.png`) : null;
    if (inStickers && fs.existsSync(inStickers)) out[state] = inStickers;
    else if (REQUIRED_STATES.includes(state)) {
      throw new Error(`No ${state} image: pass --${state} <png> or put ${state}.png in --stickers`);
    }
  }
  return out;
}

function readPng(file) {
  try { return decodePng(fs.readFileSync(file)); } catch (err) {
    throw new Error(`${file}: ${err.message}${err.code === 'PNG_UNSUPPORTED' ? ' (convert it to an 8-bit, non-interlaced PNG first)' : ''}`);
  }
}

// Stickers carry wide transparent margins round the figure; the page
// centres and fits what it is given, so the figure itself is kept, with a
// 2% margin for its outline.
function trimToFigure(image) {
  const box = contentBox(image);
  if (!box) return image;
  const pad = Math.round(0.02 * Math.max(box.w, box.h));
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  return cropImage(image, x, y, Math.min(image.width, box.x + box.w + pad) - x, Math.min(image.height, box.y + box.h + pad) - y);
}

// Trims to the figure and scales it to fit `size` on its longer side (never up).
function stateImage(file, size) {
  const image = trimToFigure(readPng(file));
  const longer = Math.max(image.width, image.height);
  if (longer <= size) return image;
  const k = size / longer;
  return scaleImage(image, Math.max(1, Math.round(image.width * k)), Math.max(1, Math.round(image.height * k)));
}

// The page shows the avatar in a circle, scaled to cover it: the shorter
// side becomes `size` (never scaled up) and the centred square is kept.
function squareAvatar(file, size) {
  const image = readPng(file);
  const shorter = Math.min(image.width, image.height);
  const side = Math.min(size, shorter);
  const scaled = side < shorter
    ? scaleImage(image, Math.max(side, Math.round((image.width * side) / shorter)), Math.max(side, Math.round((image.height * side) / shorter)))
    : image;
  return cropImage(scaled, Math.floor((scaled.width - side) / 2), Math.floor((scaled.height - side) / 2), side, side);
}

function writePng(dir, name, image, what) {
  const body = encodePng(image);
  if (body.length > MAX_IMAGE_BYTES) {
    throw new Error(`${what} is ${body.length} bytes at ${image.width}×${image.height}, over the ${MAX_IMAGE_BYTES}-byte limit; use a smaller --height`);
  }
  fs.writeFileSync(path.join(dir, name), body);
  return { name, width: image.width, height: image.height, bytes: body.length };
}

function build(args, { log = console.log } = {}) {
  const out = path.resolve(args.out);
  const files = sources(args);
  fs.mkdirSync(out, { recursive: true });
  const written = [writePng(out, 'avatar.png', squareAvatar(args.avatar, args.avatarSize), 'the avatar')];
  const images = {};
  for (const [state, file] of Object.entries(files)) {
    written.push(writePng(out, `${state}.png`, stateImage(file, args.height), `the ${state} image`));
    images[state] = `${state}.png`;
  }
  const manifest = { name: args.name, avatar: 'avatar.png', images };
  fs.writeFileSync(path.join(out, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
  const persona = loadPersona(out);
  for (const f of written) log(`${f.name}: ${f.width}×${f.height}, ${Math.round(f.bytes / 1024)} KB`);
  log(`Persona "${persona.name}" is ready in ${out}. Set POLYGRAM_TALK_PERSONA_DIR=${out} for polygram-talk and restart it.`);
  return { out, manifest, written };
}

function main(argv = process.argv.slice(2), opts = {}) {
  return build(parseArgs(argv), opts);
}

if (require.main === module) {
  try { main(); } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { main, parseArgs };
