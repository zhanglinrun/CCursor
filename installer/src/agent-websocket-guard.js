/** Shared Agent WebSocket bypass guard for both legacy and Agent Host bundles. */
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

export const AGENT_WS_GATE_MARKER = '__byokAgentWebSocketGateDisabled';
export const AGENT_WS_ORIGINS_MARKER = '__byokAgentWebSocketOriginsDisabled';

// Compatibility with the first Agent Host-only implementation already deployed.
const OLD_GATE_MARKER = '__byokAgentHostWebSocketGateDisabled';
const OLD_ORIGINS_MARKER = '__byokAgentHostWebSocketOriginsDisabled';
const NAL_GATE = 'nal_websocket_client';
const INFERENCE_GATE = 'run_inference_websocket_client';
const DISABLED_PREFIX = '__byok_disabled_';

function parseBundle(source, label) {
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  }
  catch (error) {
    throw new Error(`${label} JavaScript parse failed: ${error.message}`);
  }
}

function websocketAstInfo(source, label) {
  const ast = parseBundle(source, label);
  const gateLiterals = [];
  const disabledGates = new Set();
  const acceptedOriginArrays = [];

  function recordGate(node, value, ancestors) {
    if (typeof value !== 'string') return;
    const disabled = value.startsWith(DISABLED_PREFIX);
    const name = disabled ? value.slice(DISABLED_PREFIX.length) : value;
    if (name !== NAL_GATE && name !== INFERENCE_GATE) return;
    const parent = ancestors[ancestors.length - 2];
    if ((parent?.type === 'Property' || parent?.type === 'MethodDefinition' || parent?.type === 'PropertyDefinition')
        && parent.key === node) return;
    if (parent?.type === 'TaggedTemplateExpression') return;
    if (!disabled) gateLiterals.push({ node, name });
    else if (source.startsWith(`/*${AGENT_WS_GATE_MARKER}*/`, node.end)
      || source.startsWith(`/*${OLD_GATE_MARKER}*/`, node.end)) disabledGates.add(name);
  }

  walk.ancestor(ast, {
    Literal(node, _state, ancestors) {
      recordGate(node, node.value, ancestors);
    },
    TemplateLiteral(node, _state, ancestors) {
      if (node.expressions.length !== 0) return;
      recordGate(node, node.quasis[0]?.value?.cooked, ancestors);
    },
    ArrayExpression(node) {
      const values = node.elements
        .filter(Boolean)
        .map(element => element.type === 'Literal' ? element.value : undefined);
      if (values.includes('https://api.playground.cursor.sh') && values.includes('https://api2.cursor.sh')) {
        acceptedOriginArrays.push(node);
      }
    },
  });

  return { gateLiterals, disabledGates, acceptedOriginArrays };
}

function hasOriginsMarker(source) {
  return source.includes(AGENT_WS_ORIGINS_MARKER) || source.includes(OLD_ORIGINS_MARKER);
}

function hasNalStack(source) {
  // Export name + protocol path is independent of feature-gate rollout values.
  // A renamed gate therefore fails closed instead of being mistaken for no WS.
  return source.includes('/agent/v1/run')
    && source.includes('createAgentRunWebSocketSelection');
}

function hasInferenceSelector(source) {
  return source.includes('createRunInferenceWebSocketSelection');
}

export function hasAgentWebSocketStack(source) {
  return hasNalStack(source) || hasInferenceSelector(source) || source.includes(INFERENCE_GATE);
}

export function isAgentWebSocketDisabled(source, label = 'Agent network bundle') {
  if (!hasAgentWebSocketStack(source)) return true;
  return isWebSocketAstDisabled(source, websocketAstInfo(source, label));
}

function isWebSocketAstDisabled(source, info) {
  return info.gateLiterals.length === 0 && info.acceptedOriginArrays.length === 0
    && (!hasNalStack(source) || (info.disabledGates.has(NAL_GATE) && hasOriginsMarker(source)))
    && (!hasInferenceSelector(source) || info.disabledGates.has(INFERENCE_GATE));
}

/** Disable both the Statsig gate lookup and accepted-origin resolver. */
export function disableAgentWebSocket(source, label = 'Agent network bundle') {
  if (!hasAgentWebSocketStack(source)) return { source, changed: false, required: false };
  const info = websocketAstInfo(source, label);
  if (isWebSocketAstDisabled(source, info)) return { source, changed: false, required: true };
  const edits = [];

  const requiredGates = [hasNalStack(source) && NAL_GATE, hasInferenceSelector(source) && INFERENCE_GATE].filter(Boolean);
  for (const name of requiredGates) {
    if (!info.disabledGates.has(name) && !info.gateLiterals.some(gate => gate.name === name)) {
      throw new Error(`${label}: expected at least one ${name} gate literal, found 0`);
    }
  }
  for (const { node, name } of info.gateLiterals) {
    edits.push({
      start: node.start,
      end: node.end,
      text: `${JSON.stringify(DISABLED_PREFIX + name)}/*${AGENT_WS_GATE_MARKER}*/`,
    });
  }

  if (hasNalStack(source) && info.acceptedOriginArrays.length === 0 && !hasOriginsMarker(source)) {
    throw new Error(`${label}: expected at least one Agent WebSocket accepted-origin set, found 0`);
  }
  for (const origins of info.acceptedOriginArrays) {
    edits.push({
      start: origins.start + 1,
      end: origins.end - 1,
      text: `/*${AGENT_WS_ORIGINS_MARKER}*/`,
    });
  }

  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].start < edits[i - 1].end) {
      throw new Error(`${label}: overlapping WebSocket guard edits detected`);
    }
  }
  edits.reverse();
  let patched = source;
  for (const edit of edits) patched = patched.slice(0, edit.start) + edit.text + patched.slice(edit.end);
  if (!isAgentWebSocketDisabled(patched, label)) throw new Error(`${label}: WebSocket disable verification failed`);
  return { source: patched, changed: edits.length > 0, required: true };
}
