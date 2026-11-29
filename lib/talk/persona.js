/**
 * The bot's persona for the call screen: a directory with persona.json and
 * its images, checked and read into memory when polygram-talk starts.
 *
 *   persona.json  { "name": "Shumabit", "avatar": "avatar.png",
 *                   "images": { "happy": "happy.png", "laughing": "…",
 *                               "shocked": "…", "working": "…",
 *                               "neutral": "…" } }      neutral is optional
 *
 * Every image is a plain file name in the directory (no path, no dotfile, no
 * symlink) with a .png, .webp, .jpg or .jpeg name whose first bytes are of
 * that type, at most MAX_IMAGE_BYTES. Anything else stops the service at
 * start with the reason: a persona that fails later would only show up as a
 * broken screen in a call.
 *
 * Only the listed files are served, from memory, so no request reaches the
 * filesystem. The page gets a normalised manifest whose image URLs carry a
 * content hash: the images themselves are cached for a year, and a rebuilt
 * persona reaches clients through new URLs once the service restarts. An
 * image is served only under its current hash, so no cache can keep new
 * content under an old URL.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MANIFEST_NAME = 'persona.json';
const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_IMAGE_BYTES = 1024 * 1024;
const MAX_NAME_CHARS = 40;
const REQUIRED_STATES = Object.freeze(['happy', 'laughing', 'shocked', 'working']);
const STATES = Object.freeze([...REQUIRED_STATES, 'neutral']);
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const URL_PREFIX = '/persona/';
const IMMUTABLE = 'public, max-age=31536000, immutable';

const startsWith = (buf, bytes, at = 0) => buf.length >= at + bytes.length && bytes.every((b, i) => buf[at + i] === b);
const IMAGE_TYPES = Object.freeze({
  '.png': { type: 'image/png', is: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  '.jpg': { type: 'image/jpeg', is: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  '.jpeg': { type: 'image/jpeg', is: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  // RIFF <size> WEBP
  '.webp': { type: 'image/webp', is: (b) => startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b, [0x57, 0x45, 0x42, 0x50], 8) },
});

function personaError(message) {
  return Object.assign(new Error(message), { code: 'PERSONA_INVALID' });
}

// Opened without following a symlink and without blocking on a FIFO, then
// checked through the open descriptor, so what is checked is what is read:
// the file cannot be swapped for a symlink between a check and the read.
const OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function readRegularFile(dir, name, maxBytes, what) {
  const notRegular = () => personaError(`${what}: ${name} must be a regular file, not a symlink or directory`);
  let fd;
  try {
    fd = fs.openSync(path.join(dir, name), OPEN_FLAGS);
  } catch (err) {
    // ELOOP: a symlink under O_NOFOLLOW (EMLINK on some BSDs).
    if (err.code === 'ELOOP' || err.code === 'EMLINK') throw notRegular();
    if (err.code === 'ENOENT') throw personaError(`${what}: ${name} is not in ${dir}`);
    throw personaError(`${what}: ${name} cannot be opened (${err.code || err.message})`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw notRegular();
    if (stat.size > maxBytes) throw personaError(`${what}: ${name} is ${stat.size} bytes, over the ${maxBytes}-byte limit`);
    const body = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = fs.readSync(fd, body, read, stat.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return body.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function checkName(name) {
  if (typeof name !== 'string' || !name.trim() || name.length > MAX_NAME_CHARS || /[\u0000-\u001f\u007f]/.test(name)) {
    throw personaError(`${MANIFEST_NAME}: name must be 1–${MAX_NAME_CHARS} printable characters`);
  }
  return name.trim();
}

function loadImage(dir, name, what) {
  if (typeof name !== 'string' || !FILE_NAME.test(name)) {
    throw personaError(`${what} must be a file name in the persona directory (letters, digits, . _ -; no path)`);
  }
  const kind = IMAGE_TYPES[path.extname(name).toLowerCase()];
  if (!kind) throw personaError(`${what}: ${name} must be .png, .webp, .jpg or .jpeg`);
  const body = readRegularFile(dir, name, MAX_IMAGE_BYTES, what);
  if (!kind.is(body)) throw personaError(`${what}: ${name} does not hold ${kind.type} data`);
  const version = crypto.createHash('sha256').update(body).digest('hex').slice(0, 12);
  return { name, body, type: kind.type, version, url: `persona/${name}?v=${version}` };
}

/**
 * @param {string} dir  absolute path of the persona directory
 * @returns {{ name: string, manifest: object, files: Map<string, { body: Buffer, type: string, cache: string, version?: string }> }}
 *   files is keyed by URL path (/persona/…); an image is served only when the
 *   request's ?v= equals its version
 * @throws an Error with code PERSONA_INVALID and the reason
 */
function loadPersona(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw personaError('the persona directory must be an absolute path');
  let dirStat;
  try { dirStat = fs.statSync(dir); } catch { throw personaError(`the persona directory ${dir} does not exist`); }
  if (!dirStat.isDirectory()) throw personaError(`${dir} is not a directory`);

  let raw;
  try {
    raw = JSON.parse(readRegularFile(dir, MANIFEST_NAME, MAX_MANIFEST_BYTES, MANIFEST_NAME).toString('utf8'));
  } catch (err) {
    if (err.code === 'PERSONA_INVALID') throw err;
    throw personaError(`${MANIFEST_NAME} is not valid JSON`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw personaError(`${MANIFEST_NAME} must be a JSON object`);
  const name = checkName(raw.name);
  const avatar = loadImage(dir, raw.avatar, `${MANIFEST_NAME}: avatar`);

  const images = raw.images;
  if (!images || typeof images !== 'object' || Array.isArray(images)) throw personaError(`${MANIFEST_NAME}: images must be an object`);
  // An unknown state is most likely a typo of a known one, which would
  // otherwise leave that state silently on its fallback.
  for (const key of Object.keys(images)) {
    if (!STATES.includes(key)) throw personaError(`${MANIFEST_NAME}: images.${key} is not a state (${STATES.join(', ')})`);
  }
  for (const state of REQUIRED_STATES) {
    if (images[state] == null) throw personaError(`${MANIFEST_NAME}: images.${state} is missing`);
  }
  const loaded = {};
  for (const state of STATES) {
    if (images[state] != null) loaded[state] = loadImage(dir, images[state], `${MANIFEST_NAME}: images.${state}`);
  }
  loaded.neutral ||= loaded.happy;

  const manifest = {
    name,
    avatar: avatar.url,
    images: Object.fromEntries(STATES.map((state) => [state, loaded[state].url])),
  };
  const files = new Map();
  files.set(`${URL_PREFIX}${MANIFEST_NAME}`, {
    body: Buffer.from(JSON.stringify(manifest)),
    type: 'application/json; charset=utf-8',
    cache: 'no-cache',
  });
  for (const image of [avatar, ...Object.values(loaded)]) {
    files.set(`${URL_PREFIX}${image.name}`, { body: image.body, type: image.type, cache: IMMUTABLE, version: image.version });
  }
  return { name, manifest, files };
}

module.exports = { loadPersona, STATES, REQUIRED_STATES, MAX_IMAGE_BYTES, MANIFEST_NAME };
