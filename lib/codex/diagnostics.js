'use strict';

const {
  lstatSync,
  readFileSync,
  realpathSync,
} = require('node:fs');
const os = require('node:os');
const { validateAccess, readProxy } = require('./deployment-policy');
const path = require('node:path');

const orchestra = require('@shumkov/orchestra');
const {
  resolvePinnedCodexBinary,
} = require('./binary');
const { resolveCodexHostIdentity } = require('./host-identity');
const {
  CODEX_PERMISSION_PROFILE_ID,
  selectCodexWorkspaceHome,
  inspectCodexHomeAnchor,
  resolveCodexTempDirectory,
} = require('./runtime-profile');
const {
  runtimeDirectory: resolveIpcRuntimeDirectory,
} = require('../ipc/runtime-directory');

const { resolveCodexRuntimeRequest } = require('../runtime-config');

const MAX_DETAIL_BYTES = 256;
const MAX_CONFIG_BYTES = 64 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;
const HOST_ID_RE = /^host:[a-f0-9]{64}$/;
const BOOT_ID_RE = /^boot:[a-f0-9]{64}$/;
const REASON_CODE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function check(name, status, detail, extra) {
  if (
    typeof detail !== 'string'
    || Buffer.byteLength(detail, 'utf8') > MAX_DETAIL_BYTES
    || /[\u0000-\u001f\u007f]/u.test(detail)
  ) {
    throw new TypeError('Codex doctor detail must be a bounded single line');
  }
  return Object.freeze({
    name,
    status,
    detail,
    ...(extra === undefined ? {} : { extra: Object.freeze({ ...extra }) }),
  });
}

function safeErrorCode(error) {
  return typeof error?.code === 'string'
    && /^(?:CODEX|IPC)_[A-Z0-9_]{1,96}$/.test(error.code)
    ? error.code
    : null;
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === ''
    || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function defaultTemporaryRoots() {
  const roots = new Set();
  for (const candidate of [
    os.tmpdir(),
    '/tmp',
    '/private/tmp',
    '/var/tmp',
    '/private/var/folders',
  ]) {
    try {
      roots.add(realpathSync(candidate));
    } catch {}
  }
  return [...roots];
}

function assertOwnedPath(target, {
  directory,
  mode,
  temporaryRoots = [],
  genericCodexHome = null,
}) {
  if (
    typeof target !== 'string'
    || !path.isAbsolute(target)
    || realpathSync(target) !== target
    || temporaryRoots.some((root) => isWithin(root, target))
    || (genericCodexHome && target === genericCodexHome)
  ) {
    throw new Error('unsafe Codex deployment path');
  }
  const stat = lstatSync(target);
  if (
    stat.isSymbolicLink()
    || (directory ? !stat.isDirectory() : !stat.isFile())
    || (stat.mode & 0o777) !== mode
    || (
      typeof process.getuid === 'function'
      && stat.uid !== process.getuid()
    )
    || (!directory && stat.nlink !== 1)
  ) {
    throw new Error('unsafe Codex deployment ownership or mode');
  }
}

function inspectCodexHome(codexHome, dependencies) {
  assertOwnedPath(codexHome, {
    directory: true,
    mode: 0o700,
    temporaryRoots: dependencies.temporaryRoots,
    genericCodexHome: dependencies.genericCodexHome,
  });
  for (const file of ['config.toml', 'auth.json']) {
    if (file === 'auth.json') {
      try { lstatSync(path.join(codexHome, file)); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    }
    assertOwnedPath(path.join(codexHome, file), {
      directory: false,
      mode: 0o600,
    });
  }
}

function readCodexOwnedConfig(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  const stat = lstatSync(configPath);
  if (stat.size > MAX_CONFIG_BYTES) {
    throw new Error('Codex owned config exceeded the inspection bound');
  }
  return readFileSync(configPath, 'utf8');
}

function inspectCodexProfile(raw, profileId, codex) {
  validateAccess(codex.access);
  const { provider } = readProxy(codex.proxy);
  const escapedProfile = profileId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const required = [
    new RegExp(`^default_permissions\\s*=\\s*"${escapedProfile}"\\s*$`, 'm'),
    /^approval_policy\s*=\s*"never"\s*$/m,
    /^web_search\s*=\s*"live"\s*$/m,
    /^\[features\]\s*\ngoals\s*=\s*false\s*$/m,
    new RegExp(
      `^\\[permissions\\."${escapedProfile}"\\.network\\]\\s*\\n`
        + 'enabled\\s*=\\s*true\\s*$',
      'm',
    ),
  ];
  const section = (name) => {
    const header = `[${name}]`;
    const lines = raw.split('\n');
    const start = lines.findIndex((line) => line.trim() === header);
    if (start < 0 || lines.filter((line) => line.trim() === header).length !== 1) return [];
    const body = [];
    for (const line of lines.slice(start + 1)) {
      if (line.trim().startsWith('[')) break;
      if (line.trim() && !line.trim().startsWith('#')) body.push(line.trim());
    }
    return body.sort();
  };
  const equalLines = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected.sort());
  if (!required.every((pattern) => pattern.test(raw))
    || !/^model_provider\s*=\s*"cliproxyapi"\s*$/m.test(raw)
    || !equalLines(section(`permissions.${JSON.stringify(profileId)}.filesystem`), ['":root" = "write"'])
    || !equalLines(section('memories'), ['generate_memories = false', 'use_memories = false'])
    || !equalLines(section('model_providers.cliproxyapi'), Object.entries(provider).map(
      ([key, value]) => `${key} = ${JSON.stringify(value)}`,
    ))) {
    throw new Error('Codex owned profile is unavailable');
  }
}

function configuredWorkspaces(config) {
  const workspaces = new Set();
  const defaultCwd = config?.defaults?.cwd;
  for (const chat of Object.values(config?.chats ?? {})) {
    if (!chat || typeof chat !== 'object') continue;
    const chatCwd = chat.cwd ?? defaultCwd;
    if (typeof chatCwd === 'string') workspaces.add(chatCwd);
    for (const topic of Object.values(chat.topics ?? {})) {
      if (!topic || typeof topic !== 'object') continue;
      const topicCwd = topic.cwd ?? chatCwd;
      if (typeof topicCwd === 'string') workspaces.add(topicCwd);
    }
  }
  return [...workspaces];
}

function readLeases(db) {
  if (!db || typeof db.prepare !== 'function') return undefined;
  return db.prepare(`
    SELECT session_key, generation_id, status, quarantine_reason
      FROM codex_session_leases
     ORDER BY updated_ts ASC, session_key ASC
  `).all();
}

function leaseCheck(db) {
  if (!db) {
    return check(
      'codex-lease',
      'warn',
      'not checked because the database is unavailable',
      { runtime: 'codex', scope: 'daemon', status: 'unknown' },
    );
  }
  let leases;
  try {
    leases = readLeases(db);
  } catch (error) {
    return check(
      'codex-lease',
      'warn',
      'lease table is unavailable; apply the Codex schema before enablement',
      {
        runtime: 'codex',
        scope: 'daemon',
        status: 'unknown',
        code: safeErrorCode(error),
      },
    );
  }
  const rows = Array.isArray(leases) ? leases : [];
  const invalid = rows.find((row) => !['clear', 'active', 'quarantined'].includes(row?.status));
  if (invalid) {
    return check(
      'codex-lease',
      'fail',
      'Codex session lease has an invalid state',
      {
        runtime: 'codex',
        scope: 'daemon',
        status: 'invalid',
        rebootRequired: false,
        serviceRestartRequired: true,
      },
    );
  }
  const quarantined = rows.filter((row) => row.status === 'quarantined');
  if (quarantined.length > 0) {
    const first = quarantined[0];
    const reasonCode = typeof first.quarantine_reason === 'string'
      && first.quarantine_reason.length <= 96
      && REASON_CODE_RE.test(first.quarantine_reason)
      ? first.quarantine_reason
      : null;
    return check(
      'codex-lease',
      'fail',
      quarantined.length === 1
        ? 'Codex session cleanup is unverified; restart the Polygram service after containment completes'
        : `${quarantined.length} Codex sessions have unverified cleanup; restart the Polygram service after containment completes`,
      {
        runtime: 'codex',
        scope: 'daemon',
        status: 'quarantined',
        ownerPresent: quarantined.some((row) => typeof row.generation_id === 'string'),
        quarantinedCount: quarantined.length,
        rebootRequired: false,
        serviceRestartRequired: true,
        reasonCode,
      },
    );
  }
  const active = rows.filter((row) => row.status === 'active');
  if (active.length > 0) {
    return check(
      'codex-lease',
      'warn',
      active.length === 1
        ? 'one native Codex generation is active'
        : `${active.length} native Codex generations are active`,
      {
        runtime: 'codex',
        scope: 'daemon',
        status: 'active',
        ownerPresent: active.some((row) => typeof row.generation_id === 'string'),
        activeCount: active.length,
        rebootRequired: false,
      },
    );
  }
  return check(
    'codex-lease',
    'ok',
    'native Codex session leases are clear',
    {
      runtime: 'codex',
      scope: 'daemon',
      status: 'clear',
      ownerPresent: false,
      activeCount: 0,
      rebootRequired: false,
    },
  );
}

function dependenciesWithDefaults(input = {}) {
  let genericCodexHome = path.join(os.homedir(), '.codex');
  try {
    genericCodexHome = realpathSync(genericCodexHome);
  } catch {}
  return {
    resolveBinary:
      input.resolveBinary ?? resolvePinnedCodexBinary,
    resolveHostIdentity:
      input.resolveHostIdentity ?? resolveCodexHostIdentity,
    protocolSchema:
      input.protocolSchema ?? orchestra.codexProtocolSchema,
    resolveTargetPin:
      input.resolveTargetPin ?? orchestra.resolveCodexTargetPin,
    profileId:
      input.profileId ?? CODEX_PERMISSION_PROFILE_ID,
    temporaryRoots:
      input.temporaryRoots ?? defaultTemporaryRoots(),
    ipcTemporaryRoots:
      input.ipcTemporaryRoots ?? defaultTemporaryRoots(),
    resolveIpcRuntimeDirectory:
      input.resolveIpcRuntimeDirectory ?? resolveIpcRuntimeDirectory,
    genericCodexHome:
      input.genericCodexHome ?? genericCodexHome,
  };
}

async function collectCodexDoctorChecks({
  config,
  db,
  dependencies: dependencyOverrides,
  processEnv = process.env,
} = {}) {
  if (
    !config?.codex
    || typeof config.codex !== 'object'
    || Array.isArray(config.codex)
  ) {
    return [check(
      'codex-runtime',
      'ok',
      'not configured',
      { runtime: 'codex', configured: false },
    )];
  }

  const dependencies = dependenciesWithDefaults(dependencyOverrides);
  const checks = [];
  let targetPin;
  try {
    targetPin = dependencies.resolveTargetPin();
    const receipt = await dependencies.resolveBinary({
      binaryPath: config.codex.binary,
      env: { POLYGRAM_CODEX_BIN: config.codex.binary },
    });
    if (
      receipt?.target !== targetPin?.target
      || receipt?.version !== targetPin?.cliVersion
      || receipt?.sha256 !== targetPin?.binarySha256
    ) {
      throw new Error('pinned Codex binary receipt mismatch');
    }
    checks.push(check(
      'codex-binary',
      'ok',
      `pinned runtime verified (${targetPin.cliVersion})`,
      {
        runtime: 'codex',
        pinned: true,
        target: targetPin.target,
        version: targetPin.cliVersion,
      },
    ));
  } catch (error) {
    checks.push(check(
      'codex-binary',
      'fail',
      'pinned runtime verification failed',
      {
        runtime: 'codex',
        pinned: false,
        code: safeErrorCode(error),
      },
    ));
  }

  const selectedHomes = new Set();
  const anchor = config.codex.home ?? processEnv.POLYGRAM_CODEX_HOME;
  let selectionError = null;
  try {
    validateAccess(config.codex.access);
    readProxy(config.codex.proxy);
    inspectCodexHomeAnchor({ codexHome: anchor, processEnv });
    for (const [chatId, chat] of Object.entries(config.chats ?? {})) {
      for (const threadId of [null, ...Object.keys(chat.topics ?? {})]) {
        const request = resolveCodexRuntimeRequest({ config, chatId, threadId });
        if (request) {
          const options = { codexHome: anchor, workspace: request.cwd, processEnv };
          selectedHomes.add(selectCodexWorkspaceHome(options).codexHome);
          selectCodexWorkspaceHome(options, { requireBinding: true });
        }
      }
    }
  } catch (error) { selectionError = error; }

  try {
    if (selectionError) throw selectionError;
    for (const home of selectedHomes) inspectCodexHome(home, dependencies);
    checks.push(check(
      'codex-home',
      selectedHomes.size ? 'ok' : 'warn',
      selectedHomes.size ? 'selected workspace homes are persistent mode-0700 directories'
        : 'no Codex-selected workspace home to inspect',
      {
        runtime: 'codex',
        dedicated: true,
      },
    ));
  } catch (error) {
    checks.push(check(
      'codex-home',
      'fail',
      'dedicated CODEX_HOME is missing, temporary, aliased, or has unsafe permissions',
      {
        runtime: 'codex',
        dedicated: false,
        code: safeErrorCode(error),
      },
    ));
  }

  const schema = dependencies.protocolSchema;
  if (
    typeof targetPin?.target === 'string'
    && schema?.cliVersion === targetPin.cliVersion
    && schema?.binarySha256ByTarget?.[targetPin.target]
      === targetPin.binarySha256
    && SHA256_RE.test(schema?.generatedProtocolV2CanonicalSha256)
  ) {
    checks.push(check(
      'codex-protocol',
      'ok',
      'installed protocol schema matches the pinned runtime',
      {
        runtime: 'codex',
        target: targetPin.target,
        version: targetPin.cliVersion,
        schemaPinned: true,
      },
    ));
  } else {
    checks.push(check(
      'codex-protocol',
      'fail',
      'installed protocol schema does not match the pinned runtime',
      { runtime: 'codex', schemaPinned: false },
    ));
  }

  let ownedConfig;
  try {
    if (selectionError) throw selectionError;
    for (const home of selectedHomes) {
      inspectCodexHome(home, dependencies);
      ownedConfig = readCodexOwnedConfig(home);
      inspectCodexProfile(ownedConfig, dependencies.profileId, config.codex);
    }
    checks.push(check(
      'codex-profile',
      selectedHomes.size ? 'ok' : 'warn',
      selectedHomes.size ? 'selected workspace homes have owned trusted CLIProxy profiles'
        : 'no Codex-selected workspace profile; runtime preflight is still required',
      {
        runtime: 'codex',
        profile: dependencies.profileId,
        available: selectedHomes.size > 0,
      },
    ));
  } catch (error) {
    checks.push(check(
      'codex-profile',
      'fail',
      'owned Codex permission profile is missing or drifted',
      {
        runtime: 'codex',
        profile: dependencies.profileId,
        available: false,
        code: safeErrorCode(error),
      },
    ));
  }

  try {
    const ipcRuntimeDirectory = dependencies.resolveIpcRuntimeDirectory();
    assertOwnedPath(ipcRuntimeDirectory, {
      directory: true,
      mode: 0o700,
      temporaryRoots: dependencies.ipcTemporaryRoots,
    });
    checks.push(check(
      'codex-ipc-root',
      'ok',
      'daemon IPC runtime directory has owner-only permissions',
      {
        runtime: 'codex',
        ownerOnly: true,
      },
    ));
  } catch (error) {
    checks.push(check(
      'codex-ipc-root',
      'fail',
      'daemon IPC runtime directory is missing, temporary, aliased, or has unsafe permissions',
      {
        runtime: 'codex',
        ownerOnly: false,
        code: safeErrorCode(error),
      },
    ));
  }

  try {
    const codexTmp = resolveCodexTempDirectory(processEnv);
    if (
      [anchor, ...selectedHomes].some((home) => typeof home !== 'string'
        || isWithin(home, codexTmp) || isWithin(codexTmp, home))
      || configuredWorkspaces(config).some((workspace) => (
        isWithin(workspace, codexTmp) || isWithin(codexTmp, workspace)
      ))
    ) {
      throw new Error('Codex temp root overlaps protected runtime state');
    }
    checks.push(check(
      'codex-tmpdir',
      'ok',
      'Codex child temp directory has owner-only permissions',
      {
        runtime: 'codex',
        ownerOnly: true,
        source: processEnv.POLYGRAM_CODEX_TMPDIR
          ? 'polygram'
          : 'inherited',
      },
    ));
  } catch (error) {
    checks.push(check(
      'codex-tmpdir',
      'fail',
      'Codex child temp directory is missing, aliased, overlapping, or has unsafe permissions',
      {
        runtime: 'codex',
        ownerOnly: false,
        code: safeErrorCode(error),
      },
    ));
  }

  checks.push(check(
    'codex-model-catalog',
    'warn',
    'offline doctor does not start Codex; authenticated profile and model availability require preflight',
    { runtime: 'codex', checked: false, requiresPreflight: true },
  ));

  try {
    const identity = dependencies.resolveHostIdentity();
    if (
      !HOST_ID_RE.test(identity?.stableHostId)
      || !BOOT_ID_RE.test(identity?.bootSessionId)
    ) {
      throw new Error('invalid Codex host identity projection');
    }
    checks.push(check(
      'codex-identity',
      'ok',
      'stable host and kernel boot-session identities are available',
      {
        runtime: 'codex',
        stableHostAvailable: true,
        bootSessionAvailable: true,
      },
    ));
  } catch (error) {
    checks.push(check(
      'codex-identity',
      'fail',
      'stable host or kernel boot-session identity is unavailable',
      {
        runtime: 'codex',
        stableHostAvailable: false,
        bootSessionAvailable: false,
        code: safeErrorCode(error),
      },
    ));
  }

  checks.push(leaseCheck(db));
  checks.push(check(
    'codex-native-background',
    'warn',
    'detached and background servers are unsupported in the native beta; hard loss requires verified containment cleanup',
    {
      runtime: 'codex',
      detachedBackgroundSupported: false,
      hardLossRebootRequired: false,
      containmentCleanupRequired: true,
    },
  ));
  return checks;
}

module.exports = {
  collectCodexDoctorChecks,
};
