import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NATIVE_LOCAL_LOOP_REDIRECT } from '../src/defaults.js';

test('loadRoutes preserves mode and merges native RPCs into existing BYOK routes', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ccursor-routes-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.ccursor');
  mkdirSync(dir);
  const file = join(dir, 'routes.json');
  const readConfig = 'const { loadRoutes } = await import(process.argv[1]); console.log(JSON.stringify(loadRoutes()));';
  const runSSE = 'agent.v1.AgentService/RunSSE';
  const inference = 'aiserver.v1.InferenceService/RunInferenceSSE';
  const custom = 'custom.v1.Service/Method';
  const old = [runSSE, inference, custom];
  for (const mode of [1, 'on', 0, false, 'off']) {
    const initial = JSON.stringify({ byokMode: mode, redirect: old, server: { port: 4488 } });
    writeFileSync(file, initial);
    const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', readConfig, new URL('../src/routes.js', import.meta.url).href], {
      env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(loaded.status, 0, loaded.stderr);
    const config = JSON.parse(loaded.stdout);
    assert.equal(config.byokMode, mode);
    assert.equal(config.server.port, 4488);
    assert.deepEqual(config.redirect, mode === 1 || mode === 'on'
      ? [...old, ...NATIVE_LOCAL_LOOP_REDIRECT.filter(route => route !== inference)]
      : old);
    assert.equal(readFileSync(file, 'utf8'), initial);
  }
});
