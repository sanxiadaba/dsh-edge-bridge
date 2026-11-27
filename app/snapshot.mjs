// Accessibility-tree rendering and element refs for agent-facing snapshots.
//
// A ref is an opaque `eN` id bound to a CDP backendNodeId. Refs are valid for
// one document generation: navigating the top frame invalidates all of them,
// and a stale ref must fail loudly instead of resolving to some other node.

const SKIP_ROLES = new Set(['none', 'InlineTextBox', 'LineBreak']);
const CONTAINER_ROLES = new Set(['button', 'link', 'heading', 'textbox', 'listitem', 'cell', 'tab', 'option']);

export const ACTIONABLE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'tab',
]);

function propertyMap(node) {
  const out = {};
  for (const prop of node.properties || []) {
    if (prop && prop.name) out[prop.name] = prop.value?.value;
  }
  return out;
}

function describe(node) {
  const role = node.role?.value || '';
  const name = String(node.name?.value || '').trim();
  const value = node.value?.value;
  const props = propertyMap(node);
  let text = role;
  if (name) text += ` "${name.slice(0, 200)}"`;
  if (value !== undefined && value !== '') text += ` value="${String(value).slice(0, 120)}"`;
  for (const key of ['level', 'checked', 'expanded', 'selected', 'disabled', 'required', 'readonly', 'invalid']) {
    const v = props[key];
    if (v !== undefined && v !== false && v !== 'false') text += ` [${key}=${v}]`;
  }
  if (props.valuetext) text += ` [valuetext="${String(props.valuetext).slice(0, 80)}"]`;
  return text;
}

/**
 * Render an AX tree as indented lines.
 * `uidFor(backendDOMNodeId, node)` may return a ref id; it is called once per
 * rendered node so the caller can register it.
 */
export function renderAxTree(nodes, { maxNodes = 4000, maxDepth = Infinity, uidFor = () => null } = {}) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const roots = nodes.filter((n) => !n.parentId || n.role?.value === 'RootWebArea');
  const lines = [];
  let total = 0;

  const walk = (node, depth) => {
    if (!node || depth > maxDepth) return;
    const role = node.role?.value || '';
    const name = String(node.name?.value || '').trim();
    const value = node.value?.value;
    const parent = node.parentId ? byId.get(node.parentId) : null;
    const duplicateText =
      role === 'StaticText' &&
      parent &&
      CONTAINER_ROLES.has(parent.role?.value) &&
      String(parent.name?.value || '').trim() === name;
    const empty = !name && value === undefined && ['generic', 'StaticText'].includes(role);

    let rendered = false;
    if (!node.ignored && role && !SKIP_ROLES.has(role) && !duplicateText && !empty) {
      const uid = node.backendDOMNodeId ? uidFor(node.backendDOMNodeId, node) : null;
      const line = describe(node);
      total += 1;
      rendered = true;
      if (lines.length < maxNodes) {
        lines.push({
          depth,
          line,
          uid,
          role,
          name,
          value,
          nodeId: node.nodeId,
          backendNodeId: node.backendDOMNodeId ?? null,
          actionable: ACTIONABLE_ROLES.has(role),
        });
      }
    }

    for (const childId of node.childIds || []) {
      const child = byId.get(childId);
      if (child) walk(child, rendered ? depth + 1 : depth);
    }
  };

  for (const root of roots) walk(root, 0);
  return { lines, total, truncated: total > lines.length };
}

export function formatSnapshotText(lines) {
  return lines
    .map((entry) => `${'  '.repeat(entry.depth)}- ${entry.line}${entry.uid ? ` [uid=${entry.uid}]` : ''}`)
    .join('\n');
}

export class RefRegistry {
  constructor() {
    this.byUid = new Map();
    this.byBackend = new Map();
    this.seq = 0;
    this.generation = 0;
  }

  beginDocument() {
    this.generation += 1;
    this.byUid.clear();
    this.byBackend.clear();
    this.seq = 0;
  }

  beginSnapshot() {
    this.byUid.clear();
  }

  uidFor(backendNodeId, node) {
    const key = String(backendNodeId);
    let uid = this.byBackend.get(key);
    if (!uid) {
      uid = `e${++this.seq}`;
      this.byBackend.set(key, uid);
    }
    this.byUid.set(uid, {
      uid,
      backendNodeId,
      role: node.role?.value || '',
      name: String(node.name?.value || '').trim(),
      generation: this.generation,
    });
    return uid;
  }

  get(uid) {
    return this.byUid.get(String(uid)) || null;
  }
}

export function staleRefError(uid, generation) {
  const err = new Error(
    `uid ${uid} is stale or not in the current snapshot (document generation ${generation}); call snapshot again`,
  );
  err.code = 'STALE_REF';
  return err;
}
