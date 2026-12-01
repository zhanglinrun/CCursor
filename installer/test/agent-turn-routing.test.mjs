import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import * as acorn from 'acorn';
import {
  assertTurnRouteShape,
  guardTurnRoute,
  hasTurnRouter,
  isTurnRouteGuarded,
  mayContainTurnRoute,
  TURN_ROUTE_MARKER,
} from '../src/agent-turn-route-guard.js';

const FINGERPRINT = '@anysphere/agent-host:local-loop-turn-router';
const GUARD_TEST = 'globalThis.__byokRpcRouted&&globalThis.__byokRpcRouted("/agent.v1.AgentService/RunSSE")';
const INFERENCE = '/aiserver.v1.InferenceService/RunInferenceSSE';
const RUN_SSE = '/agent.v1.AgentService/RunSSE';

for (const route of [
  '{runtime:"managed-local",reason:"eligible"}',
  '{ reason: "eligible", runtime: "managed-local" }',
  "{ 'runtime': 'managed-local', 'reason': 'eligible' }",
]) {
  test(`eligible turn is wrapped in a conditional guard: ${route}`, () => {
    const source = `const log=${JSON.stringify(FINGERPRINT)};function route(){return ${route}}`;
    assert.equal(hasTurnRouter(source), true);
    assert.equal(isTurnRouteGuarded(source), false);
    assert.deepEqual(assertTurnRouteShape([{ file: 'main.js', source }]), { required: true });
    const result = guardTurnRoute(source, 'test.js');
    assert.equal(result.changed, 1);
    acorn.parse(result.source, { ecmaVersion: 'latest' });
    // 未接管 (BYOK OFF): globalThis.__byokRpcRouted 未定义 → 原分支
    const actualRoute = new Function(`${result.source}; return route();`)();
    assert.equal(actualRoute.runtime, 'managed-local');
    assert.equal(actualRoute.reason, 'eligible');
    // BYOK 接管 RunSSE → connect 分支
    globalThis.__byokRpcRouted = path => path === RUN_SSE;
    try {
      const pinned = new Function(`${result.source}; return route();`)();
      assert.equal(pinned.runtime, 'connect');
      assert.equal(pinned.reason, 'byok-connect-routed');
    }
    finally {
      delete globalThis.__byokRpcRouted;
    }
    assert.ok(result.source.includes(TURN_ROUTE_MARKER));
    assert.equal(isTurnRouteGuarded(result.source), true);
    const repeated = guardTurnRoute(result.source, 'test.js');
    assert.equal(repeated.changed, 0);
  });
}

test('routes with extra properties are left untouched (shape change => fail closed)', () => {
  const source = `const log=${JSON.stringify(FINGERPRINT)};const route={runtime:"managed-local",reason:"eligible",disposition:"primary"};`;
  assert.equal(mayContainTurnRoute(source), true);
  assert.throws(() => assertTurnRouteShape([{ file: 'main.js', source }]), /not found/);
});

test('private inference route is never touched', () => {
  const source = `const log=${JSON.stringify(FINGERPRINT)};const route={runtime:"managed-local",reason:"private-inference-eligible"};`;
  const result = guardTurnRoute(source, 'test.js');
  assert.equal(result.source, source);
  assert.equal(result.changed, 0);
  assert.equal(isTurnRouteGuarded(source), true);
});

test('bundles without the routing fingerprint do not require the guard', () => {
  const source = 'const route={runtime:"managed-local",reason:"eligible"};';
  assert.equal(hasTurnRouter(source), false);
  assert.deepEqual(assertTurnRouteShape([{ file: 'main.js', source }]), { required: false });
});

test('chunks without a logger name can still be guarded via content', () => {
  const source = `const chunkRoute={runtime:"managed-local",reason:"eligible"};`;
  assert.equal(mayContainTurnRoute(source), true);
  const result = guardTurnRoute(source, '61.js');
  assert.equal(result.changed, 1);
  assert.equal(isTurnRouteGuarded(result.source, '61.js'), true);
});

test('quote style variations are located by AST, not literals', () => {
  const source = `const log=${JSON.stringify(FINGERPRINT)};const changed={"runtime":"managed-local","reason":"eligible"};`;
  const result = guardTurnRoute(source, 'test.js');
  assert.equal(result.changed, 1);
  assert.ok(result.source.includes(GUARD_TEST));
  // 守卫是条件包裹 (三元), 原字面量仍在 else 分支 —— 验证的是 test 侧引用了路由判定
  assert.ok(result.source.includes(`${GUARD_TEST}?{runtime:"connect",reason:"byok-connect-routed",disposition:"fallback"}:{"runtime":"managed-local","reason":"eligible"}`));
});

test('fingerprint without any eligible target fails closed', () => {
  const source = `const log=${JSON.stringify(FINGERPRINT)};const native={runtime:"connect",reason:"byok-connect-routed"};`;
  // 有指纹但连 eligible 字面量都没有 → mayContainTurnRoute 为 false, 不算 required
  assert.equal(mayContainTurnRoute(source), false);
  assert.deepEqual(assertTurnRouteShape([{ file: 'main.js', source }]), { required: false });
  const result = guardTurnRoute(source, 'test.js');
  assert.equal(result.changed, 0);
});

const ELIGIBLE = '{runtime:"managed-local",reason:"eligible"}';
const CONNECT = '{runtime:"connect",reason:"byok-connect-routed",disposition:"fallback"}';
const REAL_ROUTER = `
const log = "${FINGERPRINT}";
const loop = "agent_host_local_loop";
const fallback = reason => ({runtime:"connect",reason});
function fail(reason){return {runtime:"fail",reason}}
function turn(caps){return async request=>{
  if(!caps.available)return fallback("managed-local-unavailable");
  let enabled;
  const override = request.localLoopGateEnabled;
  if(void 0!==override)enabled=override;
  else{
    const reader=caps.reader;
    if(void 0===reader||void 0===reader.checkFeatureGate)return fallback("gate-reader-unavailable");
    try{enabled=!0===await reader.checkFeatureGate(loop)}catch(e){return caps.warn(e),fallback("gate-check-failed")}
  }
  const denied=!0===caps.observeGate(enabled);
  if(!enabled)return fallback("gate-off");
  if(denied)return fallback("enrollment-denied");
  if(request.credentials)return fallback("byok-connect-routed");
  const reason=request.unsupported;
  return void 0!==reason?fail(reason):${ELIGIBLE}
}}
`;

const STARTUP = `
const startupGate = "agent_host_local_loop";
function load(cursor){
  return (async()=>cursor.checkFeatureGate(startupGate))().catch(error=>(cursor.warn("Failed to evaluate agent_host_local_loop; using backend NAL",error),!1))
}
`;

test('native inference bypasses the gate and enrollment and falls back for unsupported turns', async () => {
  const sandbox = { __byokRpcRouted: path => path === INFERENCE || path === RUN_SSE };
  const { source } = guardTurnRoute(REAL_ROUTER);
  acorn.parse(source, { ecmaVersion: 'latest' });
  const turn = vm.runInNewContext(source + ';turn', sandbox);
  const unexpectedGateRead = () => assert.fail('BYOK inference should skip gate evaluation');
  const options = { available: true, observeGate: unexpectedGateRead, warn: unexpectedGateRead };
  for (const reader of [undefined, { checkFeatureGate: unexpectedGateRead }]) {
    const route = turn({ ...options, reader });
    assert.equal((await route({})).runtime, 'managed-local');
    assert.equal((await route({ localLoopGateEnabled: false })).runtime, 'managed-local');
    const unsupported = await route({ unsupported: 'direct-meta-subagent-not-supported' });
    assert.deepEqual({ ...unsupported }, { runtime: 'connect', reason: 'byok-connect-routed', disposition: 'fallback' });
    assert.equal((await route({ credentials: true })).reason, 'byok-connect-routed');
  }
  assert.equal((await turn({ ...options, available: false })({})).reason, 'managed-local-unavailable');
  assert.equal(isTurnRouteGuarded(source), true);
  assert.equal(guardTurnRoute(source).changed, 0);
});

test('legacy BYOK falls back for eligible turns and routing OFF preserves the original decisions', async () => {
  const sandbox = { __byokRpcRouted: path => path === RUN_SSE };
  const turn = vm.runInNewContext(guardTurnRoute(REAL_ROUTER).source + ';turn', sandbox);
  const options = { available: true, reader: { checkFeatureGate: () => true }, warn() {}, observeGate: () => false };
  assert.equal((await turn(options)({})).reason, 'byok-connect-routed');
  sandbox.__byokRpcRouted = () => false;
  assert.equal((await turn(options)({})).runtime, 'managed-local');
  assert.equal((await turn(options)({ unsupported: 'direct-meta-subagent-not-supported' })).runtime, 'fail');
  assert.equal((await turn(options)({ localLoopGateEnabled: false })).reason, 'gate-off');
  assert.equal((await turn({ ...options, reader: undefined })({})).reason, 'gate-reader-unavailable');
  assert.equal((await turn({ ...options, reader: { checkFeatureGate() { throw Error('unavailable'); } } })({})).reason, 'gate-check-failed');
  assert.equal((await turn({ ...options, observeGate: () => true })({})).reason, 'enrollment-denied');
  sandbox.__byokRpcRouted = path => path === INFERENCE;
  assert.equal((await turn({ ...options, reader: undefined })({})).runtime, 'managed-local');
});

test('upgrades the old eligible-route ternary in place and guards the startup loader', async () => {
  const legacy = REAL_ROUTER.replace(ELIGIBLE, `(/*${TURN_ROUTE_MARKER}*/${GUARD_TEST}?${CONNECT}:${ELIGIBLE})`) + STARTUP;
  assert.equal(isTurnRouteGuarded(legacy), false);
  const { source } = guardTurnRoute(legacy);
  assert.doesNotMatch(source, /\/\*__byokTurnRouteGuard\*\//);
  assert.equal(guardTurnRoute(source).changed, 0);

  const sandbox = {};
  const { load, turn } = vm.runInNewContext(source + ';({load,turn})', sandbox);
  let calls = 0;
  const cursor = { checkFeatureGate(gate) {
    assert.equal(gate, 'agent_host_local_loop');
    calls++;
    return false;
  } };
  assert.equal(await load(cursor), false);
  sandbox.__byokAgentHostUrlRewrite = true;
  assert.equal(await load(cursor), true);
  delete sandbox.__byokAgentHostUrlRewrite;
  sandbox.__byokRpcRouted = () => false;
  const available = await load(cursor);
  assert.equal(available, true);
  assert.equal(calls, 1);
  const route = turn({ available, reader: cursor, observeGate: () => false });
  assert.equal((await route({})).reason, 'gate-off');
  sandbox.__byokRpcRouted = path => path === INFERENCE;
  assert.equal((await route({})).runtime, 'managed-local');
});

test('rejects unrecognized gate and startup shapes', () => {
  assert.throws(() => guardTurnRoute(REAL_ROUTER.replace('if(!enabled)return', 'while(!enabled)return')), /turn gate shape changed/);
  assert.throws(() => guardTurnRoute(STARTUP.replace('cursor.checkFeatureGate', 'cursor.readGate')), /startup gate check has an unrecognized shape/);
});
