/**
 * The two secrets the custom-LLM pass-through reads, each from its own file,
 * on every request (rotation needs no restart).
 *
 * - The custom-LLM secret: what ElevenLabs sends as `Authorization: Bearer`
 *   (the agent's workspace secret holds the same value). Owner-only, regular
 *   file, not a symlink: anyone who reads it can spend the subscription.
 * - The CLIProxy client config `{ enabled, base_url, client_key }`
 *   (`/etc/polygram/<bot>-claude-proxy.json`, root:<user> 0640, written by
 *   umi-vps-infra). `base_url` must be a loopback http URL, so the client key
 *   can never be sent off the host.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MAX_FILE_BYTES = 4096;
const SECRET_SHAPE = /^[\x21-\x7E]{16,512}$/;
const CLIENT_KEY_SHAPE = /^[\x21-\x7E]{8,512}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function configError(code) {
  return Object.assign(new Error(`talk llm: ${code}`), { code });
}

function readSmallFile(file, { ownerOnly }) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    throw configError('LLM_CONFIG_UNREADABLE');
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw configError('LLM_CONFIG_MALFORMED');
    if (ownerOnly) {
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw configError('LLM_SECRET_NOT_OWNED');
      if ((stat.mode & 0o077) !== 0) throw configError('LLM_SECRET_MODE');
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** The custom-LLM secret, or a coded error. */
function readLlmSecret(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw configError('LLM_SECRET_NOT_CONFIGURED');
  const secret = readSmallFile(file, { ownerOnly: true }).trim();
  if (!SECRET_SHAPE.test(secret)) throw configError('LLM_SECRET_MALFORMED');
  return secret;
}

/** @returns {{ enabled: boolean, baseUrl: string, clientKey: string }} */
function readCliproxyConfig(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw configError('CLIPROXY_NOT_CONFIGURED');
  let cfg;
  try { cfg = JSON.parse(readSmallFile(file, { ownerOnly: false })); } catch (err) {
    throw err?.code ? err : configError('CLIPROXY_CONFIG_MALFORMED');
  }
  if (!cfg || typeof cfg !== 'object' || typeof cfg.enabled !== 'boolean'
    || typeof cfg.base_url !== 'string' || typeof cfg.client_key !== 'string' || !CLIENT_KEY_SHAPE.test(cfg.client_key)) {
    throw configError('CLIPROXY_CONFIG_MALFORMED');
  }
  let url;
  try { url = new URL(cfg.base_url); } catch { throw configError('CLIPROXY_CONFIG_MALFORMED'); }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password) {
    throw configError('CLIPROXY_NOT_LOOPBACK');
  }
  return { enabled: cfg.enabled, baseUrl: url.origin, clientKey: cfg.client_key };
}

module.exports = { readLlmSecret, readCliproxyConfig, readSmallFile };
