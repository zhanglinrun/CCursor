/**
 * Tests for patch-agent-host-gate.js
 *
 * 覆盖:
 *   - 锚点存在 → 强制 `this._agentHostEnabled=false` + marker, 幂等
 *   - 无锚点 (pre-3.23) → 静默跳过
 *   - patch 后仍可被 acorn 解析 (语法未破坏)
 *   - inspect / check 报告正确
 *   - 真实 3.23.12 workbench 副本可选验证 (env BYOK_REAL_BUNDLE=1)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import * as acorn from 'acorn';

import {
  AGENT_HOST_GATE_MARKER,
  checkAgentHostGatePatch,
  hasAgentHostGateAnchor,
  inspectAgentHostGatePatch,
  isAgentHostGateFullyPatched,
  isAgentHostGatePatched,
  needsAgentHostGatePatch,
  patchAgentHostGate,
  prepareAgentHostGatePatch,
} from '../src/patch-agent-host-gate.js';
import { guardAgentHostTopology, hasAgentHostTopology, TOPOLOGY_MARKER } from '../src/agent-host-topology.js';
import { buildHookPayload } from '../src/patch-inject.js';
import { DEFAULT_ROUTES } from '../src/defaults.js';

/** 模拟 3.23.12 压缩产物中的 enablement service 片段 */
const FIXTURE_WITH_ANCHOR = '/*header*/'
  + 'var yc={localMode:!1};'
  + 'class CursorAgentHostEnablementService{'
  + 'constructor(e,t,i){var r=!1;'
  + 'if(!yc.localMode)try{r=e.checkFeatureGate("cursor_agent_host",{disableExposureLog:i})}'
  + 'catch(s){t.error("x")}'
  + 'this._agentHostEnabled=r||i,t.info(`[CursorAgentHostEnablementService] cursor_agent_host gate is ${r?"enabled":"disabled"}`)}'
  + 'isCursorAgentHostEnabled(){return this._agentHostEnabled}}'
  + '/*tail*/';

const FIXTURE_NO_ANCHOR = '/*old*/var a=1;function f(){return a+1}/*end*/';

function makePaths(desktopSource, glassSource) {
  const dir = mkdtempSync(join(tmpdir(), 'byok-gate-'));
  const workbenchJs = join(dir, 'out', 'vs', 'workbench', 'workbench.desktop.main.js');
  const glassJs = join(dir, 'out', 'vs', 'workbench', 'workbench.glass.main.js');
  const productJson = join(dir, 'product.json');
  mkdirSync(join(dir, 'out', 'vs', 'workbench'), { recursive: true });
  writeFileSync(workbenchJs, desktopSource);
  if (glassSource !== null) writeFileSync(glassJs, glassSource);
  writeFileSync(productJson, JSON.stringify({ checksums: {} }));
  return { dir, paths: { appRoot: dir, workbenchJs, glassJs, productJson } };
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

test('forces the gate off and is idempotent', () => {
  const { dir, paths } = makePaths(FIXTURE_WITH_ANCHOR, FIXTURE_WITH_ANCHOR);
  try {
    assert.equal(needsAgentHostGatePatch(paths), true);
    assert.equal(isAgentHostGateFullyPatched(paths), false);

    const changed = patchAgentHostGate(paths);
    assert.equal(changed, 2, 'both renderer bundles patched');

    const out = readFileSync(paths.workbenchJs, 'utf-8');
    assert.ok(out.includes(AGENT_HOST_GATE_MARKER), 'marker present');
    assert.ok(out.includes('this._agentHostEnabled=false'), 'flag forced to false');
    assert.ok(!out.includes('this._agentHostEnabled=r||i'), 'original RHS replaced');
    // 关键: 赋值语句后面的日志调用必须原样保留 (不能被当成 RHS 吞掉)
    assert.ok(
      out.includes(',t.info(`[CursorAgentHostEnablementService] cursor_agent_host gate is ${r?"enabled":"disabled"}`)'),
      'following log call preserved',
    );
    // 未破坏其余代码
    assert.ok(out.includes('isCursorAgentHostEnabled(){return this._agentHostEnabled}}'));
    assert.ok(out.includes('/*header*/') && out.includes('/*tail*/'));

    assert.equal(isAgentHostGatePatched(out), true);
    assert.equal(needsAgentHostGatePatch(paths), false);
    assert.equal(isAgentHostGateFullyPatched(paths), true);

    // 幂等: 第二次不再改动
    assert.equal(patchAgentHostGate(paths), 0);
    assert.equal(readFileSync(paths.workbenchJs, 'utf-8'), out);
  }
  finally { cleanup(dir); }
});

test('patched output is still valid JavaScript', () => {
  const { dir, paths } = makePaths(FIXTURE_WITH_ANCHOR, null);
  try {
    patchAgentHostGate(paths);
    const out = readFileSync(paths.workbenchJs, 'utf-8');
    // 整段 fixture 可解析
    assert.doesNotThrow(() => acorn.parse(out, { ecmaVersion: 'latest', sourceType: 'module' }));
    // 赋值点右侧仍是合法表达式: 第一个元素为 false, 后面的日志调用继续存在
    const rhsStart = out.indexOf('this._agentHostEnabled=') + 'this._agentHostEnabled='.length;
    let node = acorn.parseExpressionAt(out, rhsStart, { ecmaVersion: 'latest', sourceType: 'module' });
    const seqLen = node.type === 'SequenceExpression' ? node.expressions.length : 1;
    if (node.type === 'SequenceExpression') node = node.expressions[0];
    assert.equal(node.type, 'Literal');
    assert.equal(node.value, false);
    assert.ok(seqLen >= 2, 'log call still part of the statement');
  }
  finally { cleanup(dir); }
});

// 回归: 拓扑守卫 (agent-host-topology.js) 先把 RHS 包成 `(globalThis.__byokAgentHostTopology?…:…)`。
// gate 在其后运行, 若 parseExpressionAt 不保留括号, node.end 停在闭括号之前,
// 替换后留下孤立的 `)` → 整个 bundle 语法错误, renderer 白屏 (0.1.3 实测)。
test('RHS wrapped by the topology guard is replaced whole (no dangling paren)', () => {
  const guardedRhs = '(/*__byokAgentHostTopology*/globalThis.__byokAgentHostTopology?globalThis.__byokAgentHostTopology(r||i):(r||i))';
  const fixture = FIXTURE_WITH_ANCHOR.replace('r||i,t.info', `${guardedRhs},t.info`);
  assert.notEqual(fixture, FIXTURE_WITH_ANCHOR, 'fixture must contain the guarded RHS');
  const { dir, paths } = makePaths(fixture, null);
  try {
    patchAgentHostGate(paths);
    const out = readFileSync(paths.workbenchJs, 'utf-8');
    // 整个文件必须仍然可解析 —— 旧实现会在闭括号前截断, 留下孤立 `)`
    assert.doesNotThrow(() => acorn.parse(out, { ecmaVersion: 'latest', sourceType: 'module' }));
    assert.ok(out.includes(`this._agentHostEnabled=false${AGENT_HOST_GATE_MARKER},t.info`),
      'assignment replaced whole, trailing `,t.info` preserved');
    assert.ok(!out.includes('}),t.info(`[CursorAgentHostEnablementService'), 'no dangling paren before the log call');
  }
  finally { cleanup(dir); }
});

test('skips pre-3.13 builds without a service anchor or known assignment', () => {
  assert.equal(hasAgentHostTopology(FIXTURE_NO_ANCHOR), false);
  assert.equal(hasAgentHostGateAnchor(FIXTURE_NO_ANCHOR), false);
  assert.deepEqual(guardAgentHostTopology(FIXTURE_NO_ANCHOR, 'desktop'), { source: FIXTURE_NO_ANCHOR, changed: false });
  assert.deepEqual(prepareAgentHostGatePatch(FIXTURE_NO_ANCHOR, 'desktop'), { source: FIXTURE_NO_ANCHOR });
  const { dir, paths } = makePaths(FIXTURE_NO_ANCHOR, null);
  try {
    assert.equal(needsAgentHostGatePatch(paths), false);
    assert.equal(isAgentHostGateFullyPatched(paths), true);
    assert.equal(patchAgentHostGate(paths), 0);
    assert.equal(readFileSync(paths.workbenchJs, 'utf-8'), FIXTURE_NO_ANCHOR);
  }
  finally { cleanup(dir); }
});

test('fails closed when the service has an unrecognized topology field', (t) => {
  const source = FIXTURE_WITH_ANCHOR.replaceAll('_agentHostEnabled', '_newTopologyFlag');
  const error = /\[CursorAgentHostEnablementService\] found without a recognized topology assignment \(installer needs update\)/;
  assert.equal(hasAgentHostTopology(source), true);
  assert.equal(hasAgentHostGateAnchor(source), true);
  assert.throws(() => guardAgentHostTopology(source, 'desktop'), error);
  assert.throws(() => prepareAgentHostGatePatch(source, 'desktop'), error);

  const { dir, paths } = makePaths(source, null);
  t.after(() => cleanup(dir));
  assert.equal(checkAgentHostGatePatch(paths), false);
  assert.throws(() => patchAgentHostGate(paths), error);
  assert.equal(readFileSync(paths.workbenchJs, 'utf-8'), source);
});

test('inspect + check report per-target state', () => {
  const { dir, paths } = makePaths(FIXTURE_WITH_ANCHOR, FIXTURE_NO_ANCHOR);
  try {
    let report = inspectAgentHostGatePatch(paths);
    assert.equal(report.find(r => r.label === 'desktop').hasAnchor, true);
    assert.equal(report.find(r => r.label === 'desktop').patched, false);
    assert.equal(report.find(r => r.label === 'glass').hasAnchor, false);

    assert.equal(checkAgentHostGatePatch(paths), true, 'dry-run matchable');

    patchAgentHostGate(paths);
    report = inspectAgentHostGatePatch(paths);
    assert.equal(report.find(r => r.label === 'desktop').patched, true);
  }
  finally { cleanup(dir); }
});

test('forces the gate off for Cursor 3.31+ this._topologyEnabled= and is idempotent', () => {
  const fixture331 = '/*header*/'
    + 'class CursorAgentHostEnablementService{'
    + 'constructor(e,t,i,n){let u=!1,l=!1,c=!1;'
    + 'this._isGlass=n.isGlass===!0,this._topologyEnabled=u&&!l||c,this._logService.info(`[CursorAgentHostEnablementService] effective=${this.isCursorAgentHostEnabled()}`)}'
    + 'isCursorAgentHostEnabled(){return this._topologyEnabled&&(this._isGlass||!0)}}'
    + '/*tail*/';
  const { dir, paths } = makePaths(fixture331, fixture331);
  try {
    assert.equal(needsAgentHostGatePatch(paths), true);
    assert.equal(patchAgentHostGate(paths), 2);
    const out = readFileSync(paths.workbenchJs, 'utf-8');
    assert.doesNotThrow(() => acorn.parse(out, { ecmaVersion: 'latest', sourceType: 'module' }));
    assert.ok(out.includes(`this._topologyEnabled=false${AGENT_HOST_GATE_MARKER},this._logService.info`));
    assert.equal(needsAgentHostGatePatch(paths), false);
    assert.equal(patchAgentHostGate(paths), 0);
  }
  finally { cleanup(dir); }
});

test('guardAgentHostTopology preserves parenthesized RHS without leaving a dangling paren', () => {
  const src = 'class S{constructor(){this._topologyEnabled=(a||b),log("[CursorAgentHostEnablementService]")}}';
  const guarded = guardAgentHostTopology(src, 'desktop');
  assert.equal(guarded.changed, true);
  assert.doesNotThrow(() => acorn.parse(guarded.source, { ecmaVersion: 'latest', sourceType: 'module' }));
  assert.ok(guarded.source.includes(',log("[CursorAgentHostEnablementService]")'));
});

test('both topology patches select the enablement service when both fields appear', (t) => {
  const unrelated = 'class Unrelated{constructor(){this._agentHostEnabled=true}}';
  const service = 'class S{constructor(){this._topologyEnabled=(a||b),log("[CursorAgentHostEnablementService]")}}';
  const guarded = guardAgentHostTopology(unrelated + service, 'desktop');
  assert.equal(guarded.changed, true);
  assert.ok(guarded.source.startsWith(unrelated));
  assert.ok(guarded.source.includes(`this._topologyEnabled=(/*${TOPOLOGY_MARKER}*/`));
  assert.equal(guardAgentHostTopology(guarded.source, 'desktop').changed, false);

  const guardedGlass = guardAgentHostTopology(service + unrelated, 'glass');
  assert.ok(guardedGlass.source.endsWith(unrelated));
  assert.ok(guardedGlass.source.includes(`this._topologyEnabled=(/*${TOPOLOGY_MARKER}*/`));
  assert.equal(guardAgentHostTopology(guardedGlass.source, 'glass').changed, false);

  const { dir, paths } = makePaths(guarded.source, guardedGlass.source);
  t.after(() => cleanup(dir));
  assert.equal(patchAgentHostGate(paths), 2);
  const patchedService = service.replace('(a||b)', `false${AGENT_HOST_GATE_MARKER}`);
  for (const [file, expected] of [[paths.workbenchJs, unrelated + patchedService], [paths.glassJs, patchedService + unrelated]]) {
    const patched = readFileSync(file, 'utf-8');
    assert.equal(patched, expected);
    assert.doesNotThrow(() => acorn.parse(patched, { ecmaVersion: 'latest' }));
  }
  assert.equal(patchAgentHostGate(paths), 0);
});

test('rev6 topology enables local windows and selects legacy remotely only under BYOK', () => {
  for (const label of ['desktop', 'glass']) {
    for (const remoteAuthority of ['', 'ssh-remote+test']) {
      for (const byokMode of [1, 0, false, 'off']) {
        const context = {
          vscode: { context: { configuration: () => ({ remoteAuthority }) } },
        };
        const routes = { ...DEFAULT_ROUTES, byokMode };
        vm.runInNewContext(buildHookPayload(true, label, routes, { routingOnly: true }), context);
        const topology = context.__byokAgentHostTopology;
        if (byokMode === 1) {
          assert.equal(topology(false), !remoteAuthority);
          assert.equal(topology(true), !remoteAuthority);
        }
        else {
          assert.equal(topology(false), false);
          assert.equal(topology(true), true);
        }
      }
    }
  }
});

test('recovers a guarded RHS from the legacy gate backup or uses true when backups are absent', (t) => {
  const { dir, paths: { workbenchJs } } = makePaths(FIXTURE_WITH_ANCHOR, null);
  t.after(() => cleanup(dir));
  const guarded = guardAgentHostTopology(FIXTURE_WITH_ANCHOR, 'desktop').source;
  const forced = prepareAgentHostGatePatch(guarded, 'desktop').source;
  const fallback = guardAgentHostTopology(forced, 'desktop', workbenchJs);
  assert.match(fallback.source, /__byokAgentHostTopology\(true\):true\),t\.info/);
  assert.doesNotMatch(fallback.source, /BYOK-AGENT-HOST-GATE-OFF/);
  assert.doesNotThrow(() => acorn.parse(fallback.source, { ecmaVersion: 'latest' }));

  writeFileSync(workbenchJs + '.backup-byok-agent-host-gate-2026-12-01T02-10-43', guarded);
  assert.equal(guardAgentHostTopology(forced, 'desktop', workbenchJs).source, guarded);
});

test('optional: legacy gate patch on a real renderer bundle', { skip: process.env.BYOK_REAL_BUNDLE !== '1' }, () => {
  const real = process.env.BYOK_REAL_BUNDLE_PATH
    || '/Applications/Cursor.app/Contents/Resources/app/out/vs/workbench/workbench.desktop.main.js';
  if (!existsSync(real)) return;
  const { dir, paths } = makePaths(readFileSync(real, 'utf-8'), null);
  try {
    if (isAgentHostGatePatched(readFileSync(paths.workbenchJs, 'utf-8'))) {
      // 真机已打过补丁 (例如本地已应用) → 幂等跳过
      assert.equal(patchAgentHostGate(paths), 0);
      assert.equal(isAgentHostGateFullyPatched(paths), true);
      return;
    }
    assert.equal(needsAgentHostGatePatch(paths), true);
    const changed = patchAgentHostGate(paths);
    assert.equal(changed, 1);
    const out = readFileSync(paths.workbenchJs, 'utf-8');
    assert.ok(isAgentHostGatePatched(out));
  }
  finally { cleanup(dir); }
});
