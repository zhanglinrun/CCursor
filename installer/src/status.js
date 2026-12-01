/**
 * ccursor status — check install state
 */
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { findCursorPathsDetailed, formatDiagnostic } from './detect.js';
import { isExtensionInstalled } from './extension-embed.js';
import { hasBackup } from './backup.js';
import { CCURSOR_DIR } from './routes.js';
import { PROVIDERS_FILE_NAME, ROUTES_FILE_NAME } from './defaults.js';
import { needsProxy39Patch, isProxy39Patched, getProxy39Target } from './patch-proxy-39.js';
import { inspectAlwaysLocalPatch } from './patch-always-local.js';
import { getAgentHostBackupTargets, inspectAgentHostPatch } from './patch-agent-host.js';
import { hasAgentHostTopology, isAgentHostTopologyGuarded } from './agent-host-topology.js';
import { isInjectCurrent, isInjectPatched } from './patch-inject.js';
import { inspectVerifiedHashSync } from './inject.js';

const ok = s => `\x1b[32m✓ ${s}\x1b[0m`;
const fail = s => `\x1b[31m✗ ${s}\x1b[0m`;
const na = s => `\x1b[2m- ${s}\x1b[0m`;

export async function status() {
  const { paths, diagnostic } = findCursorPathsDetailed();
  if (!paths) {
    console.log(fail('Cursor installation not found'));
    console.log('');
    console.log(formatDiagnostic(diagnostic));
    return;
  }

  console.log(`Cursor: ${paths.appRoot}\n`);

  // Extension
  const extInstalled = isExtensionInstalled(paths);
  console.log(extInstalled ? ok('Extension installed') : fail('Extension not installed'));

  for (const [file, label] of [[paths.workbenchJs, 'desktop'], [paths.glassJs, 'glass']]) {
    if (!existsSync(file)) {
      console.log(na(`workbench.${label}.main.js not found`));
      continue;
    }
    const wb = readFileSync(file, 'utf-8');
    const current = isInjectCurrent(wb);
    console.log(current ? ok(`Renderer hook injected (${label})`)
      : isInjectPatched(wb) ? fail(`Renderer hook outdated (${label}) — run "ccursor inject"`)
        : fail(`Renderer hook not injected (${label})`));
    if (hasAgentHostTopology(wb)) {
      console.log(current && isAgentHostTopologyGuarded(wb)
        ? ok(`Agent Host topology guarded (local: enabled under BYOK, remote: legacy fallback) — ${label}`)
        : fail(`Agent Host topology needs the current renderer hook (${label}) — run "ccursor inject"`));
    }
  }

  // Legacy Agent transport (cursor-always-local)
  const alwaysLocal = inspectAlwaysLocalPatch(paths);
  if (alwaysLocal.present) {
    console.log(alwaysLocal.router ? ok('Legacy Agent HTTP/1.1 router active') : fail('Legacy Agent HTTP/1.1 router missing'));
    console.log(alwaysLocal.wait ? ok('Legacy Agent server wait active') : fail('Legacy Agent server wait missing'));
    if (alwaysLocal.websocketRequired) {
      console.log(alwaysLocal.websocketDisabled
        ? ok('Legacy Agent WebSocket bypass disabled')
        : fail('Legacy Agent WebSocket bypass is active'));
    }
  }
  else {
    console.log(na('cursor-always-local not found'));
  }

  // Independent Agent Host transport (Cursor 3.13+)
  const agentHost = inspectAgentHostPatch(paths);
  if (!agentHost.present) {
    console.log(na('cursor-agent-host not found (pre-3.13)'));
  }
  else {
    console.log(agentHost.router ? ok('Agent Host HTTP/1.1 router active') : fail('Agent Host HTTP/1.1 router missing'));
    console.log(agentHost.wait ? ok('Agent Host server wait active') : fail('Agent Host server wait missing'));
    if (agentHost.turnRouteRequired) {
      console.log(agentHost.turnRoute
        ? ok('Agent Host local-loop startup and turn routing guarded')
        : fail('Agent Host local-loop routing guard needs an upgrade'));
    }
    else if (agentHost.entryValid) {
      console.log(na('Agent Host turn router not present (pre-3.16.29)'));
    }
    else {
      console.log(fail('Agent Host turn router state unknown (entry unreadable)'));
    }
    console.log(agentHost.networkTargets.length > 0
      ? ok(`Agent Host network target verified (${agentHost.networkTargets.map(file => file.split(/[\\/]/).pop()).join(', ')})`)
      : fail('Agent Host network target not found'));
    if (agentHost.websocketTargets.length > 0) {
      console.log(agentHost.websocketDisabled
        ? ok('Agent Host WebSocket bypass disabled')
        : fail('Agent Host WebSocket bypass is active'));
    }
    else {
      console.log(na('Agent Host WebSocket transport not present (3.13–3.15)'));
    }
  }

  // Built-in extension hash table sync (extensionHostProcess.js)
  const hashSync = inspectVerifiedHashSync(paths);
  if (hashSync.hasCheck) {
    if (hashSync.error) {
      console.log(fail(`Built-in extension hash table unreadable (${hashSync.error})`));
    }
    else if (hashSync.synced) {
      console.log(ok('Built-in extension hash table synced'));
    }
    else {
      console.log(fail(`Built-in extension hash table out of sync (${hashSync.mismatched.join(', ')}) — run "inject"`));
    }
  }

  // Sig bypass
  if (existsSync(paths.extensionHostJs)) {
    const eh = readFileSync(paths.extensionHostJs, 'utf-8');
    const bypassed = eh.includes('if(!1)') && !/if\(!\w\.valid\)/.test(eh);
    console.log(bypassed ? ok('Signature bypass active') : fail('Signature bypass not active'));
  } else {
    console.log(na('extensionHostProcess.js not found'));
  }

  // Cursor 3.9+ always-local singleton BYOK router/proxy sync
  if (needsProxy39Patch(paths)) {
    console.log(isProxy39Patched(paths) ? ok('Cursor 3.9 singleton BYOK router/proxy patch active') : fail('Cursor 3.9 singleton BYOK router/proxy patch missing'));
  } else if (existsSync(getProxy39Target(paths))) {
    console.log(na('Cursor 3.9 singleton BYOK router/proxy patch not required'));
  }

  // ~/.ccursor 资源
  console.log('');
  const routesPath = join(CCURSOR_DIR, ROUTES_FILE_NAME);
  const providersPath = join(CCURSOR_DIR, PROVIDERS_FILE_NAME);
  console.log(existsSync(routesPath) ? ok(`routes.json: ${routesPath}`) : fail(`routes.json missing at ${routesPath}`));
  console.log(existsSync(providersPath) ? ok(`providers.json: ${providersPath}`) : fail(`providers.json missing at ${providersPath}`));

  // Backups
  console.log('');
  const backupFiles = [...new Set([
    paths.workbenchJs,
    paths.glassJs,
    paths.alwaysLocalMain,
    paths.alwaysLocalSingletonJs,
    paths.extensionHostJs,
    paths.productJson,
    ...getAgentHostBackupTargets(paths),
  ])];
  const backupCount = backupFiles.filter(f => hasBackup(f)).length;
  console.log(`Backups: ${backupCount}/${backupFiles.length} files backed up`);
}
