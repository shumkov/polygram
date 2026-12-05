'use strict';

const fs = require('node:fs');
const path = require('node:path');
const orchestraDefault = require('@shumkov/orchestra');
const { resolveAgyDeploymentConfig } = require('./runtime-controller');

async function inspectAgyDeployment({
  config,
  processEnv = process.env,
  platform = process.platform,
  liveProbe = true,
  orchestra = orchestraDefault,
} = {}) {
  const checks = [];
  if (!config?.agy || typeof config.agy !== 'object') {
    return {
      configured: false,
      checks: [{ name: 'agy.config', status: 'info', detail: 'AGY not configured (optional)' }],
    };
  }

  let deployment;
  try {
    deployment = resolveAgyDeploymentConfig(config, { processEnv });
    checks.push({
      name: 'agy.config',
      status: 'ok',
      detail: `binary=${deployment.binary} home=${deployment.home} appDataDir=${deployment.appDataDir}`,
    });
  } catch (err) {
    return {
      configured: true,
      checks: [{ name: 'agy.config', status: 'fail', detail: err.message }],
    };
  }

  try {
    const bin = orchestra.assertAgyBinary(deployment.binary, { probeVersion: true });
    checks.push({
      name: 'agy.binary',
      status: 'ok',
      detail: `version=${bin.version} sha256=${bin.sha256.slice(0, 12)}`,
    });
  } catch (err) {
    checks.push({ name: 'agy.binary', status: 'fail', detail: `${err.code}: ${err.message}` });
  }

  try {
    orchestra.validateAppDataDir(deployment.appDataDir);
    orchestra.validateCommandPath(deployment.commandPath);
    if (fs.existsSync(deployment.home)) {
      orchestra.validateAgyHome(deployment.home, { createIfMissing: false });
      checks.push({ name: 'agy.home', status: 'ok', detail: `0700 isolated dir ${deployment.home}` });
      const describeLink = (p) => {
        try {
          const lst = fs.lstatSync(p);
          if (lst.isSymbolicLink()) return `symlink -> ${fs.readlinkSync(p)}`;
          return lst.isDirectory() ? 'dir' : 'file';
        } catch {
          return 'not-linked-yet';
        }
      };
      checks.push({
        name: 'agy.shared-workspace',
        status: 'ok',
        detail: deployment.shareUserConfig
          ? `GEMINI.md=${describeLink(path.join(deployment.home, 'GEMINI.md'))} skills=${describeLink(path.join(deployment.home, 'config', 'skills'))} shareMemory=${deployment.shareMemory}`
          : `shareUserConfig=false shareMemory=${deployment.shareMemory}`,
      });
    } else {
      checks.push({ name: 'agy.home', status: 'warn', detail: `will be created on first preflight: ${deployment.home}` });
    }
  } catch (err) {
    checks.push({ name: 'agy.home', status: 'fail', detail: `${err.code}: ${err.message}` });
  }

  try {
    orchestra.assertSubscriptionOnlySettings({
      home: deployment.home,
      appDataDir: deployment.appDataDir,
    });
    checks.push({ name: 'agy.subscription-policy', status: 'ok', detail: 'no API-key/ADC/Vertex overrides' });
  } catch (err) {
    checks.push({ name: 'agy.subscription-policy', status: 'fail', detail: `${err.code}: ${err.message}` });
  }

  if (platform === 'linux') {
    const dbus = processEnv?.DBUS_SESSION_BUS_ADDRESS || '';
    const hasUnixDbus = /^unix:path=\//.test(dbus);
    checks.push({
      name: 'agy.linux-keyring',
      status: hasUnixDbus ? 'ok' : 'warn',
      detail: hasUnixDbus
        ? 'DBUS_SESSION_BUS_ADDRESS unix socket configured'
        : 'DBUS_SESSION_BUS_ADDRESS not set (headless Linux requires unlocked Secret Service keyring + agy acp --login)',
    });
  }

  if (liveProbe) {
    try {
      const receipt = await orchestra.preflightAgyRuntime({
        binary: deployment.binary,
        home: deployment.home,
        appDataDir: deployment.appDataDir,
        commandPath: deployment.commandPath,
        cwd: process.cwd(),
        disableTelemetry: deployment.disableTelemetry,
        sourceEnv: processEnv,
      });
      checks.push({
        name: 'agy.auth',
        status: 'ok',
        detail: `tier=${receipt.tier.name} (${receipt.tier.id}), models=${receipt.models.length}, version=${receipt.version}`,
      });
    } catch (err) {
      checks.push({
        name: 'agy.auth',
        status: 'fail',
        detail: `${err.code || 'AGY_PREFLIGHT_FAILED'}: ${err.message}`,
      });
    }
  }

  return { configured: true, checks };
}

module.exports = {
  inspectAgyDeployment,
};
