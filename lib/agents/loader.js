/**
 * Per-chat agent loader.
 *
 * polygram reads the per-chat agent file itself and passes its
 * content as `systemPrompt`. The SDK's `Options.agents` is for
 * in-memory subagent definitions (the Task tool), NOT a "run THIS
 * query AS this agent" mechanism — so we resolve the agent file
 * out-of-band and inject the system prompt directly.
 *
 * Search order (rc.13+ — supports BOTH Claude Code's standard
 * single-file convention AND polygram's pre-0.8.0 directory layout):
 *
 *   1. `<cwd>/.claude/agents/<name>.md`          — Claude Code project-level
 *   2. `<homeDir>/.claude/agents/<name>.md`      — Claude Code user-level
 *   3. `<cwd>/.claude/agents/<name>/CLAUDE.md`   — polygram convention
 *      (also `AGENTS.md`, `system-prompt.txt`)
 *   4. `<homeDir>/.claude/agents/<name>/CLAUDE.md` — polygram legacy
 *      (also `AGENTS.md`, `system-prompt.txt`)
 *
 * Single-file Claude Code agents may have YAML frontmatter; we strip
 * it before using the body as systemPrompt. Frontmatter `model` /
 * `effort` are merged into the bundle.raw so composeSdkOptions can
 * use them as agent-level defaults.
 *
 * Used by `polygram.js` `buildSdkOptions(sessionKey, ctx)` —
 * Phase 1 step 14.
 *
 * Cache: agentName → resolved AgentBundle. Invalidated on SIGHUP
 * (callable via `clearCache()`). Phase 5 acceptance includes "agent
 * config edits don't require daemon restart" — but for 0.8.0
 * initial release, restart-on-edit is acceptable; clearCache hook
 * is forward-compat.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const NON_SDK_KEYS = new Set(['agent', 'autoCompactWindow', 'promptCacheTtl']);

const cache = new Map();                       // cacheKey → AgentBundle

// Resolve agent file by checking each search path in order.
// Returns { kind: 'file'|'dir', path, dir | null } or null.
// Restrict agent names to a conservative charset so they can't
// path-traverse out of the `.claude/agents/` directory. Pre-fix, an
// agent name like `../../etc/passwd` silently resolved to whatever
// existed at that path, loading arbitrary file content as the
// system prompt. Chat configs are operator-controlled (not user
// input), so the practical threat is operator typos — but pinning
// the contract removes the foot-gun.
//
// Allowed: alphanumerics, hyphen, underscore, single dots inside
// (e.g. "shumabit-finance.v2"). Forbidden: leading/trailing dot,
// consecutive dots, slashes, NUL.
const AGENT_NAME_RE = /^[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)*$/;

// rc.49: parse `<plugin>:<agent>` qualified names. Each side must
// independently satisfy AGENT_NAME_RE. Returns { plugin, agent } or
// null if not qualified or malformed.
function parseQualifiedName(name) {
  if (typeof name !== 'string' || !name.includes(':')) return null;
  const parts = name.split(':');
  if (parts.length !== 2) return null;
  const [plugin, agent] = parts;
  if (!AGENT_NAME_RE.test(plugin) || !AGENT_NAME_RE.test(agent)) return null;
  return { plugin, agent };
}

// rc.49: look up a plugin's installPath in
// ~/.claude/plugins/installed_plugins.json. Keys are
// `<name>@<marketplace>` — match by the bare `<name>` prefix and
// return the first installed entry's `installPath`. Returns null if
// not enrolled or registry unreadable.
function lookupInstalledPlugin(pluginName, homeDir) {
  const registryPath = path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json');
  if (!fs.existsSync(registryPath)) return null;
  let registry;
  try {
    registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  } catch {
    return null;
  }
  const plugins = registry?.plugins || {};
  const prefix = pluginName + '@';
  for (const key of Object.keys(plugins)) {
    if (key.startsWith(prefix)) {
      const entries = plugins[key];
      if (Array.isArray(entries) && entries[0]?.installPath) {
        return entries[0].installPath;
      }
    }
  }
  return null;
}

function resolveAgentLocation(agentName, homeDir, cwd) {
  if (typeof agentName !== 'string') return null;

  // rc.49: plugin-qualified `<plugin>:<agent>` names look up the plugin
  // from the installed registry (with fallback to ~/.claude-plugins-local/).
  // Resolution is intentionally NARROW — only the qualified form
  // searches plugin directories. Plain unqualified names keep the
  // pre-rc.49 ~/.claude/agents/ + <cwd>/.claude/agents/ behaviour.
  const qualified = parseQualifiedName(agentName);
  if (qualified) {
    const { plugin, agent } = qualified;
    const installPath = lookupInstalledPlugin(plugin, homeDir);
    if (installPath) {
      const p = path.join(installPath, 'agents', agent + '.md');
      if (fs.existsSync(p)) return { kind: 'file', path: p, dir: null };
    }
    // Fallback: ~/.claude-plugins-local/<plugin>/agents/<agent>.md
    const localPath = path.join(homeDir, '.claude-plugins-local', plugin, 'agents', agent + '.md');
    if (fs.existsSync(localPath)) return { kind: 'file', path: localPath, dir: null };
    // Last fallback: <cwd>/.claude-plugins-local/<plugin>/agents/<agent>.md.
    // Matches a project's `extraKnownMarketplaces.<m>.source.path =
    // <cwd>/.claude-plugins-local` setup — the project vendors plugins
    // under its own tree without polluting ~/.claude-plugins-local/.
    // Lowest precedence so registry + user-local still win.
    if (cwd) {
      const cwdLocal = path.join(cwd, '.claude-plugins-local', plugin, 'agents', agent + '.md');
      if (fs.existsSync(cwdLocal)) return { kind: 'file', path: cwdLocal, dir: null };
    }
    return null;
  }

  if (!AGENT_NAME_RE.test(agentName)) return null;

  const fileCandidates = [];
  if (cwd) fileCandidates.push(path.join(cwd, '.claude', 'agents', agentName + '.md'));
  fileCandidates.push(path.join(homeDir, '.claude', 'agents', agentName + '.md'));
  for (const p of fileCandidates) {
    if (fs.existsSync(p)) return { kind: 'file', path: p, dir: null };
  }
  const dirCandidates = [];
  if (cwd) dirCandidates.push(path.join(cwd, '.claude', 'agents', agentName));
  dirCandidates.push(path.join(homeDir, '.claude', 'agents', agentName));
  for (const d of dirCandidates) {
    if (fs.existsSync(d) && fs.statSync(d).isDirectory()) {
      return { kind: 'dir', path: d, dir: d };
    }
  }
  return null;
}

// Strip leading YAML frontmatter (---\n...\n---\n) from markdown.
function stripFrontmatter(content) {
  if (typeof content !== 'string' || !content.startsWith('---\n')) return content;
  const end = content.indexOf('\n---\n', 4);
  if (end === -1) return content;
  return content.slice(end + 5);
}

// Recursively expand Claude Code @<file> import directives. A line
// starting with `@<path>` is replaced with the file's contents
// (frontmatter stripped, imports recursively expanded). Paths
// resolve relative to the importing file's directory FIRST, then
// fall back to cwd. Cycle detection via visited Set.
//
// rc.15: pre-rc.15 the literal "@_shumabit-base.md" reached the
// model verbatim because polygram's loader didn't process imports.
// Symptom: agent appeared loaded but the system prompt was
// effectively empty (just an unresolved import directive).
const MAX_STRICT_IMPORT_DEPTH = 8;
const DEFAULT_STRICT_MAX_BYTES = 64 * 1024;

function isWithinDir(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function canonicalizeOptional(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  try { return fs.realpathSync(dir); }
  catch { return path.resolve(dir); }
}

function isForbiddenPath(canonical, { forbiddenRoots, exemptRoots = [] }) {
  return forbiddenRoots.some((root) => {
    if (!isWithinDir(canonical, root)) return false;
    return !exemptRoots.some((ex) => isWithinDir(canonical, ex) && isWithinDir(ex, root));
  });
}

function assertStrictAgentDir(dirPath, { allowedRoots, forbiddenRoots, exemptRoots = [] }) {
  let lstat;
  try {
    lstat = fs.lstatSync(dirPath);
  } catch (err) {
    throw Object.assign(new Error(`agent dir unreadable: ${err.message}`), { code: 'AGENT_IMPORT_FORBIDDEN' });
  }
  if (!lstat.isDirectory() || lstat.isSymbolicLink()) {
    throw Object.assign(new Error('agent dir must be a real non-symlink directory'), { code: 'AGENT_IMPORT_FORBIDDEN' });
  }
  const canonical = fs.realpathSync(dirPath);
  if (isForbiddenPath(canonical, { forbiddenRoots, exemptRoots })) {
    throw Object.assign(new Error('agent dir resolves inside a forbidden root'), { code: 'AGENT_IMPORT_FORBIDDEN' });
  }
  if (!allowedRoots.some((root) => isWithinDir(canonical, root))) {
    throw Object.assign(new Error('agent dir resolves outside allowed roots'), { code: 'AGENT_IMPORT_FORBIDDEN' });
  }
  return canonical;
}

function assertStrictAgentFile(filePath, { allowedRoots, forbiddenRoots, exemptRoots = [], maxBytes, state }) {
  let lstat;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    throw Object.assign(new Error(`agent file unreadable: ${err.message}`), { code: 'AGENT_IMPORT_FORBIDDEN' });
  }
  if (!lstat.isFile() || lstat.isSymbolicLink()) {
    throw Object.assign(new Error('agent file must be a regular non-symlink file'), { code: 'AGENT_IMPORT_FORBIDDEN' });
  }
  const canonical = fs.realpathSync(filePath);
  if (isForbiddenPath(canonical, { forbiddenRoots, exemptRoots })) {
    throw Object.assign(new Error('agent file resolves inside a forbidden root'), { code: 'AGENT_IMPORT_FORBIDDEN' });
  }
  if (!allowedRoots.some((root) => isWithinDir(canonical, root))) {
    throw Object.assign(new Error('agent file resolves outside allowed roots'), { code: 'AGENT_IMPORT_FORBIDDEN' });
  }
  if (lstat.size > maxBytes || (state.totalBytes + lstat.size) > maxBytes) {
    throw Object.assign(new Error('agent prompt exceeds size budget'), { code: 'AGENT_PROMPT_TOO_LARGE' });
  }
  const raw = fs.readFileSync(canonical, 'utf8');
  state.totalBytes += Buffer.byteLength(raw, 'utf8');
  if (state.totalBytes > maxBytes) {
    throw Object.assign(new Error('agent prompt exceeds size budget'), { code: 'AGENT_PROMPT_TOO_LARGE' });
  }
  return { canonical, raw };
}

function expandImports(content, importingFile, cwd, visited, logger, strictOpts = null, depth = 0) {
  if (typeof content !== 'string' || !content) return content;
  if (strictOpts && depth > strictOpts.maxDepth) {
    throw Object.assign(new Error('agent @-import recursion depth exceeded'), { code: 'AGENT_IMPORT_FORBIDDEN' });
  }
  const lines = content.split('\n');
  const out = [];
  for (const line of lines) {
    const m = /^@(\S+)\s*$/.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    const ref = m[1];
    if (strictOpts && path.isAbsolute(ref)) {
      throw Object.assign(new Error('absolute @-imports are forbidden in strict mode'), { code: 'AGENT_IMPORT_FORBIDDEN' });
    }
    const importingDir = path.dirname(importingFile);
    const candidates = [];
    if (path.isAbsolute(ref)) {
      candidates.push(ref);
    } else {
      candidates.push(path.join(importingDir, ref));
      if (cwd) candidates.push(path.join(cwd, ref));
    }
    let resolved = null;
    for (const c of candidates) {
      if (fs.existsSync(c)) { resolved = c; break; }
    }
    if (!resolved) {
      logger?.warn?.(`[agent-loader] @-import not found: ${ref} (in ${importingFile})`);
      out.push(line);
      continue;
    }
    let canonical = resolved;
    try { canonical = fs.realpathSync(resolved); } catch {}
    if (visited.has(canonical)) {
      logger?.warn?.(`[agent-loader] @-import cycle: ${canonical}`);
      continue;
    }
    visited.add(canonical);
    let imported = '';
    if (strictOpts) {
      const checked = assertStrictAgentFile(resolved, strictOpts);
      imported = checked.raw;
    } else {
      try {
        imported = fs.readFileSync(resolved, 'utf8');
      } catch (err) {
        logger?.error?.(`[agent-loader] reading @-import ${resolved}: ${err.message}`);
        out.push(line);
        continue;
      }
    }
    imported = stripFrontmatter(imported);
    imported = expandImports(imported, canonical, cwd, visited, logger, strictOpts, depth + 1);
    out.push(imported);
  }
  return out.join('\n');
}

// Parse a tiny subset of YAML frontmatter (key: value lines).
function parseFrontmatter(content) {
  if (typeof content !== 'string' || !content.startsWith('---\n')) return {};
  const end = content.indexOf('\n---\n', 4);
  if (end === -1) return {};
  const block = content.slice(4, end);
  const out = {};
  for (const line of block.split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[m[1]] = v;
  }
  return out;
}

/**
 * Load an agent bundle from disk.
 *
 * @param {string} agentName
 * @param {object} opts
 * @param {string} [opts.homeDir] — defaults to process.env.HOME.
 * @param {string} [opts.cwd] — chat's working directory; checked
 *   FIRST for Claude Code project-level agent discovery.
 * @param {object} [opts.logger] — error logger.
 */
function loadAgent(agentName, {
  homeDir = process.env.HOME,
  cwd = null,
  logger = console,
  strict = false,
  forbiddenRoots = [],
  maxBytes = DEFAULT_STRICT_MAX_BYTES,
  maxDepth = MAX_STRICT_IMPORT_DEPTH,
} = {}) {
  const forbiddenKey = strict ? forbiddenRoots.map(String).sort().join('|') : '';
  const cacheKey = [
    agentName,
    cwd || '',
    homeDir || '',
    strict ? `strict:${maxBytes}:${maxDepth}:${forbiddenKey}` : '',
  ].join('\x00');
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  const loc = resolveAgentLocation(agentName, homeDir, cwd);
  if (!loc) {
    const looked = [
      cwd ? cwd + '/.claude/agents/' + agentName + '.md' : null,
      homeDir + '/.claude/agents/' + agentName + '.md',
      cwd ? cwd + '/.claude/agents/' + agentName + '/' : null,
      homeDir + '/.claude/agents/' + agentName + '/',
    ].filter(Boolean).join(', ');
    throw Object.assign(
      new Error('agent not found: ' + agentName + ' (looked in ' + looked + ')'),
      { code: 'AGENT_NOT_FOUND', searchPaths: looked },
    );
  }

  let strictOpts = null;
  if (strict) {
    const homeAgentsDir = canonicalizeOptional(homeDir ? path.join(homeDir, '.claude', 'agents') : null);
    const allowedRoots = [
      canonicalizeOptional(cwd),
      homeAgentsDir,
      canonicalizeOptional(homeDir ? path.join(homeDir, '.claude-plugins-local') : null),
    ].filter(Boolean);
    const exemptRoots = homeAgentsDir ? [homeAgentsDir] : [];
    const qualified = parseQualifiedName(agentName);
    if (qualified && homeDir) {
      const pluginInstall = lookupInstalledPlugin(qualified.plugin, homeDir);
      const canonPlugin = canonicalizeOptional(pluginInstall);
      if (canonPlugin) {
        allowedRoots.push(canonPlugin);
        exemptRoots.push(canonPlugin);
      }
    }
    strictOpts = {
      allowedRoots,
      forbiddenRoots: forbiddenRoots.map(canonicalizeOptional).filter(Boolean),
      exemptRoots,
      maxBytes,
      maxDepth,
      state: { totalBytes: 0 },
    };
  }

  let systemPrompt = null;
  let frontmatter = {};
  let agentPath = loc.path;

  if (loc.kind === 'file') {
    if (strictOpts) {
      const { canonical, raw } = assertStrictAgentFile(loc.path, strictOpts);
      frontmatter = parseFrontmatter(raw);
      const stripped = stripFrontmatter(raw);
      const visited = new Set([canonical]);
      systemPrompt = expandImports(stripped, canonical, cwd, visited, logger, strictOpts, 0);
    } else {
      try {
        const raw = fs.readFileSync(loc.path, 'utf8');
        frontmatter = parseFrontmatter(raw);
        const stripped = stripFrontmatter(raw);
        let canonical = loc.path;
        try { canonical = fs.realpathSync(loc.path); } catch {}
        const visited = new Set([canonical]);
        systemPrompt = expandImports(stripped, canonical, cwd, visited, logger);
      } catch (err) {
        logger.error?.('[agent-loader] reading ' + loc.path + ': ' + err.message);
      }
    }
  } else {
    if (strictOpts) {
      assertStrictAgentDir(loc.dir, strictOpts);
    }
    for (const fname of ['CLAUDE.md', 'AGENTS.md', 'system-prompt.txt']) {
      const p = path.join(loc.dir, fname);
      if (fs.existsSync(p)) {
        if (strictOpts) {
          const { canonical, raw } = assertStrictAgentFile(p, strictOpts);
          const visited = new Set([canonical]);
          systemPrompt = expandImports(raw, canonical, cwd, visited, logger, strictOpts, 0);
          agentPath = p;
          break;
        }
        try {
          const raw = fs.readFileSync(p, 'utf8');
          let canonical = p;
          try { canonical = fs.realpathSync(p); } catch {}
          const visited = new Set([canonical]);
          systemPrompt = expandImports(raw, canonical, cwd, visited, logger);
          agentPath = p;
          break;
        } catch (err) {
          logger.error?.('[agent-loader] reading ' + p + ': ' + err.message);
        }
      }
    }
  }

  // Settings.json — only meaningful for directory-layout agents.
  let settings = {};
  if (loc.dir) {
    const settingsPath = path.join(loc.dir, 'settings.json');
    if (fs.existsSync(settingsPath)) {
      if (strictOpts) {
        const { raw } = assertStrictAgentFile(settingsPath, strictOpts);
        try {
          settings = JSON.parse(raw);
        } catch (err) {
          throw Object.assign(new Error('invalid agent settings.json: ' + err.message), { code: 'AGENT_IMPORT_FORBIDDEN' });
        }
      } else {
        try {
          settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        } catch (err) {
          logger.error?.('[agent-loader] parsing ' + settingsPath + ': ' + err.message);
        }
      }
    }
  }

  // Skills (only for directory layout).
  let skills = [];
  if (loc.dir) {
    const skillsDir = path.join(loc.dir, 'skills');
    if (fs.existsSync(skillsDir)) {
      try {
        skills = fs.readdirSync(skillsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name);
      } catch (err) {
        logger.error?.('[agent-loader] enumerating ' + skillsDir + ': ' + err.message);
      }
    }
  }

  const mcpServers = settings.mcpServers ?? {};

  // Frontmatter merged with settings — composeSdkOptions can pick up
  // model/effort overrides from either source.
  const raw = { ...frontmatter, ...settings };

  const bundle = {
    agentName,
    agentPath,
    agentDir: loc.dir,
    systemPrompt,
    skills,
    mcpServers,
    raw,
  };
  cache.set(cacheKey, bundle);
  return bundle;
}

/**
 * Compose a chat's final SdkOptions from defaults + agent + per-chat
 * overrides + per-topic overrides. Precedence (highest to lowest):
 *   topicConfig > chatConfig > agent.raw > defaults
 *
 * rc.48 added the per-topic layer (`topicConfig` arg). Per-topic
 * overrides are the principal rc.48 use case — typically loosening
 * an agent's `bypassPermissions` default to `default` for a sensitive
 * topic (so canUseTool prompts fire there) while keeping the rest of
 * the chat in bypass mode. Per-topic permissionMode MUST override the
 * chat-level one for this to work.
 *
 * @param {object} chatConfig — config.chats[chatId].
 * @param {AgentBundle|null} agentBundle — null if chat has no agent.
 * @param {object} defaults — config.defaults.
 * @param {object} [topicConfig] — per-topic overrides from
 *   getTopicConfig(chatConfig, threadId). Empty object when there's
 *   no active topic, no override config, or topic uses legacy string
 *   form. Highest precedence — overrides chatConfig.
 *
 * @returns {object} SdkOptions for `query({ options: ... })`.
 */
function composeSdkOptions(chatConfig = {}, agentBundle = null, defaults = {}, topicConfig = {}) {
  // Start with defaults — these are the lowest-priority.
  const opts = { ...defaults };
  for (const key of NON_SDK_KEYS) delete opts[key];

  // Layer agent on top.
  if (agentBundle) {
    if (agentBundle.systemPrompt) opts.systemPrompt = agentBundle.systemPrompt;
    if (agentBundle.skills?.length) opts.skills = agentBundle.skills;
    if (agentBundle.mcpServers && Object.keys(agentBundle.mcpServers).length) {
      opts.mcpServers = { ...(opts.mcpServers || {}), ...agentBundle.mcpServers };
    }
    // Agent-level model/effort/etc — only if chatConfig AND
    // topicConfig don't override.
    for (const key of ['model', 'effort', 'thinking', 'permissionMode']) {
      if (agentBundle.raw?.[key] != null
          && chatConfig[key] == null
          && topicConfig?.[key] == null) {
        opts[key] = agentBundle.raw[key];
      }
    }
  }

  for (const scope of [chatConfig, topicConfig || {}]) {
    for (const [key, value] of Object.entries(scope)) {
      if (value != null && !NON_SDK_KEYS.has(key)) opts[key] = value;
    }
  }

  return opts;
}

function clearCache() {
  cache.clear();
}

module.exports = {
  loadAgent,
  composeSdkOptions,
  clearCache,
  // Internals for tests.
  _resolveAgentLocation: resolveAgentLocation,
  _stripFrontmatter: stripFrontmatter,
  _parseFrontmatter: parseFrontmatter,
  _expandImports: expandImports,
  _cache: cache,
};
