/**
 * Cursor 3.16.29+ distributes the turn router between main.js and lazy chunks.
 * Keep the native loop available for BYOK, and retain Cursor's gate checks
 * and route decisions when the inference RPC is not routed locally.
 */
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

export const TURN_ROUTE_MARKER = '__byokTurnRouteGuard';
const ELIGIBLE_MARKER = '/*__byokTurnRouteGuardV2*/';
const UNSUPPORTED_MARKER = '/*__byokUnsupportedTurnGuard*/';
const GATES_MARKER = '/*__byokTurnGateGuard*/';
const STARTUP_MARKER = '/*__byokLocalLoopStartupGuard*/';
const STARTUP_LOG = 'Failed to evaluate agent_host_local_loop';
const LOOP_GATE = 'agent_host_local_loop';
const ROUTER_FINGERPRINTS = ['local-loop-turn-router', 'agent-host:turn-routing'];
const BYOK_INFERENCE = '__byokInference';
const routed = path => `globalThis.__byokRpcRouted&&globalThis.__byokRpcRouted("${path}")`;
const INFERENCE_ROUTED = routed('/aiserver.v1.InferenceService/RunInferenceSSE');
const CONNECT_ROUTED = routed('/agent.v1.AgentService/RunSSE');
const CONNECT_ROUTE = '{runtime:"connect",reason:"byok-connect-routed",disposition:"fallback"}';
const GATE_REASONS = new Set(['gate-reader-unavailable', 'gate-check-failed', 'gate-off', 'enrollment-denied']);

const keyName = node => node?.type === 'Identifier' ? node.name : node?.value;
const isFunction = node => ['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(node.type);
const unwrap = node => node?.type === 'ParenthesizedExpression' ? unwrap(node.expression) : node;

function parseBundle(source, label) {
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', preserveParens: true });
  }
  catch (error) {
    throw new Error(`${label} JavaScript parse failed: ${error.message}`);
  }
}

function isEligibleRoute(node) {
  if (node.properties.length !== 2) return false;
  return [['runtime', 'managed-local'], ['reason', 'eligible']].every(([key, value]) =>
    node.properties.some(p => p.type === 'Property' && !p.computed && keyName(p.key) === key
      && p.value.type === 'Literal' && p.value.value === value));
}

function scanGateSection(fn, source, label) {
  if (fn?.body.type !== 'BlockStatement') return null;
  const statements = new Set();
  const reasons = new Set();
  const reasonLiterals = new Set();
  walk.ancestor(fn.body, {
    Literal(node, _state, ancestors) {
      if (GATE_REASONS.has(node.value) && !ancestors.some(isFunction)) reasonLiterals.add(node.value);
    },
    ReturnStatement(node, _state, ancestors) {
      if (ancestors.some(isFunction)) return;
      let result = unwrap(node.argument);
      if (result?.type === 'SequenceExpression') result = unwrap(result.expressions.at(-1));
      if (result?.type !== 'CallExpression' || result.arguments.length !== 1) return;
      const reason = result.arguments[0].value;
      if (!GATE_REASONS.has(reason)) return;
      reasons.add(reason);
      statements.add(ancestors[1]);
    },
  });
  if (reasonLiterals.size === 0) return null;

  const body = fn.body.body;
  const matched = body.filter(node => statements.has(node));
  const invalid = () => new Error(`${label}: local-loop turn gate shape changed; installer needs update`);
  if (reasons.size !== reasonLiterals.size || !reasons.has('gate-off')
      || matched.length !== statements.size || matched.some(node => node.type !== 'IfStatement')) {
    throw invalid();
  }

  const first = matched[0];
  const last = matched.at(-1);
  const declaration = `const ${BYOK_INFERENCE}=${INFERENCE_ROUTED};`;
  const guard = `${declaration}${GATES_MARKER}if(!${BYOK_INFERENCE}){`;
  const start = first.start;
  if (first === last && source.startsWith(guard, start - declaration.length - GATES_MARKER.length)) {
    return { current: true };
  }

  const range = body.slice(body.indexOf(first), body.indexOf(last) + 1);
  const bindings = new Set();
  for (const node of range) {
    if (statements.has(node)) continue;
    if (node.type !== 'VariableDeclaration' || node.kind === 'var') throw invalid();
    for (const { id } of node.declarations) {
      if (id.type !== 'Identifier') throw invalid();
      bindings.add(id.name);
    }
  }
  for (const node of body.slice(body.indexOf(last) + 1)) {
    walk.simple(node, { Identifier(id) { if (bindings.has(id.name)) throw invalid(); } });
  }
  return { start, end: last.end, text: `${guard}${source.slice(start, last.end)}}` };
}

function isUnsupportedTest(node) {
  if (node.type !== 'BinaryExpression' || !['!==', '==='].includes(node.operator)) return false;
  const isUndefined = operand => (operand.type === 'Identifier' && operand.name === 'undefined')
    || (operand.type === 'UnaryExpression' && operand.operator === 'void' && operand.argument.value === 0);
  return [node.left, node.right].some(operand => operand.type === 'Identifier' && operand.name !== 'undefined')
    && [node.left, node.right].some(isUndefined);
}

function scan(source, label) {
  const ast = parseBundle(source, label);
  const slice = node => source.slice(node.start, node.end);
  const edits = [];
  const eligible = [];
  const startup = [];
  const gateNames = new Set();
  let startupLogFound = false;

  walk.ancestor(ast, {
    VariableDeclarator(node) {
      if (node.id.type === 'Identifier' && node.init?.value === LOOP_GATE) gateNames.add(node.id.name);
    },
    Literal(node) {
      if (typeof node.value === 'string' && node.value.startsWith(STARTUP_LOG)) startupLogFound = true;
    },
    CallExpression(node) {
      if (node.callee.type !== 'MemberExpression' || keyName(node.callee.property) !== 'catch') return;
      if (!node.arguments.some(arg => slice(arg).includes(STARTUP_LOG))) return;
      startup.push(unwrap(unwrap(node.callee.object)?.callee));
    },
    ObjectExpression(node, _state, ancestors) {
      if (isEligibleRoute(node)) eligible.push({ node, ancestors: [...ancestors] });
    },
  });

  const guardedFunctions = new Map();
  for (const { node, ancestors } of eligible) {
    const fn = ancestors.findLast(isFunction);
    if (!guardedFunctions.has(fn)) {
      const gates = scanGateSection(fn, source, label);
      guardedFunctions.set(fn, gates);
      if (gates && !gates.current) edits.push(gates);
    }
    const inference = guardedFunctions.get(fn) ? BYOK_INFERENCE : `(${INFERENCE_ROUTED})`;
    const legacyOnly = `!${inference}&&${CONNECT_ROUTED}`;

    // Rev1 put the RunSSE conditional around the eligible object alone.
    let route = node;
    let eligibleGuarded = false;
    const parent = ancestors.at(-2);
    const wrapper = ancestors.at(-3);
    if (parent?.type === 'ConditionalExpression' && parent.alternate === node && wrapper?.type === 'ParenthesizedExpression'
      && slice(parent.consequent) === CONNECT_ROUTE) {
      if (source.startsWith(`(/*${TURN_ROUTE_MARKER}*/`, wrapper.start) && slice(parent.test) === CONNECT_ROUTED) route = wrapper;
      if (source.startsWith(`(${ELIGIBLE_MARKER}`, wrapper.start) && slice(parent.test) === legacyOnly) {
        route = wrapper;
        eligibleGuarded = true;
      }
    }
    if (!eligibleGuarded) {
      if (route === node && (source.startsWith(`(/*${TURN_ROUTE_MARKER}*/`, wrapper?.start)
          || source.startsWith(`(${ELIGIBLE_MARKER}`, wrapper?.start))) {
        throw new Error(`${label}: existing turn route guard has an unrecognized shape`);
      }
      edits.push({ start: route.start, end: route.end, text: `(${ELIGIBLE_MARKER}${legacyOnly}?${CONNECT_ROUTE}:${slice(node)})` });
    }

    const branch = ancestors[ancestors.indexOf(route) - 1];
    if (branch?.type === 'ConditionalExpression' && isUnsupportedTest(branch.test)
        && route === (branch.test.operator === '!==' ? branch.alternate : branch.consequent)) {
      const unsupported = branch.test.operator === '!==' ? branch.consequent : branch.alternate;
      if (unwrap(unsupported).type !== 'CallExpression'
          && !slice(unsupported).startsWith(`(${UNSUPPORTED_MARKER}${inference}?${CONNECT_ROUTE}:`)) {
        throw new Error(`${label}: managed-local unsupported route has an unrecognized shape`);
      }
      if (unwrap(unsupported).type === 'CallExpression') {
        edits.push({ start: unsupported.start, end: unsupported.end,
          text: `(${UNSUPPORTED_MARKER}${inference}?${CONNECT_ROUTE}:${slice(unsupported)})` });
      }
    }
    else if (guardedFunctions.get(fn) && branch?.type !== 'ReturnStatement') {
      throw new Error(`${label}: managed-local eligible route has an unrecognized shape`);
    }
  }

  if (startupLogFound || startup.length > 0) {
    const loader = startup[0];
    const loaderGuard = 'globalThis.__byokAgentHostUrlRewrite||globalThis.__byokRpcRouted';
    const prefix = `(${STARTUP_MARKER}${loaderGuard}?true:`;
    const current = loader?.body && slice(loader.body).startsWith(prefix);
    const check = current ? unwrap(loader.body).alternate : unwrap(loader?.body);
    const gate = check?.arguments?.[0];
    if (startup.length !== 1 || loader?.type !== 'ArrowFunctionExpression' || !loader.async
      || check?.type !== 'CallExpression' || check.callee.type !== 'MemberExpression'
      || keyName(check.callee.property) !== 'checkFeatureGate' || check.arguments.length !== 1
      || !(gate.value === LOOP_GATE || (gate.type === 'Identifier' && gateNames.has(gate.name)))) {
      throw new Error(`${label}: local-loop startup gate check has an unrecognized shape`);
    }
    if (!current) edits.push({ start: loader.body.start, end: loader.body.end, text: `${prefix}${slice(loader.body)})` });
  }

  return { edits, eligible: eligible.length };
}

export function hasTurnRouter(source) {
  return ROUTER_FINGERPRINTS.some(f => source.includes(f)) && /(['"])managed-local\1/.test(source);
}

export function mayContainTurnRoute(source) {
  return source.includes(STARTUP_LOG) || (/(['"])managed-local\1/.test(source) && /(['"])eligible\1/.test(source));
}

export function isTurnRouteGuarded(source, label = 'Agent Host bundle') {
  return !mayContainTurnRoute(source) || scan(source, label).edits.length === 0;
}

export function guardTurnRoute(source, label = 'Agent Host bundle') {
  if (!mayContainTurnRoute(source)) return { source, changed: 0, guarded: 0 };
  const { edits, eligible } = scan(source, label);
  let out = source;
  let nextStart = source.length;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    if (edit.end > nextStart) throw new Error(`${label}: overlapping turn route guard edits`);
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    nextStart = edit.start;
  }
  if (edits.length > 0 && !isTurnRouteGuarded(out, label)) throw new Error(`${label}: turn route guard verification failed`);
  return { source: out, changed: edits.length, guarded: eligible };
}

export function assertTurnRouteShape(files) {
  const required = files.some(f => hasTurnRouter(f.source));
  if (!required) return { required: files.some(f => f.source.includes(STARTUP_LOG)) };
  if (!files.some(f => mayContainTurnRoute(f.source) && scan(f.source, f.file).eligible > 0)) {
    throw new Error('Agent Host turn router present but managed-local eligible route not found (shape changed; installer needs update)');
  }
  return { required: true };
}
