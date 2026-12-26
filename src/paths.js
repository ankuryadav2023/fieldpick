// Field paths: parse them, pick them out of a JSON value, and list the paths a value has.
//
// Syntax:  a.b.c        nested keys
//          items[].id   every element of an array ("[]" is optional: items.id works too)
//          items[0:20]  a slice, items[3] a single element
//          a["odd.key"] keys that contain dots or brackets
//          users.*.name every key of an object

/** "items[0:5].user.login" -> [{key:"items"},{slice:[0,5]},{key:"user"},{key:"login"}] */
export function parsePath(path) {
  const segs = [];
  let i = 0;
  const s = path.trim();
  while (i < s.length) {
    const c = s[i];
    if (c === '.') {
      i++;
    } else if (c === '[') {
      const end = closingBracket(s, i);
      if (end === -1) throw new Error(`missing "]" in "${path}"`);
      const inner = s.slice(i + 1, end).trim();
      i = end + 1;
      if (inner === '' || inner === '*') continue; // "[]" means every element, which is the default
      if (/^["']/.test(inner)) {
        segs.push({ key: quotedKey(inner) });
      } else if (/^-?\d+$/.test(inner)) {
        const n = Number(inner);
        segs.push({ slice: [n, n === -1 ? undefined : n + 1] });
      } else if (/^-?\d*:-?\d*$/.test(inner)) {
        const [a, b] = inner.split(':');
        segs.push({ slice: [a === '' ? 0 : Number(a), b === '' ? undefined : Number(b)] });
      } else {
        throw new Error(`cannot read "[${inner}]" in "${path}"`);
      }
    } else {
      let j = i;
      while (j < s.length && s[j] !== '.' && s[j] !== '[') j++;
      segs.push({ key: s.slice(i, j) });
      i = j;
    }
  }
  return segs;
}

function closingBracket(s, open) {
  const q = s[open + 1];
  if (q === '"' || q === "'") {
    let i = open + 2;
    while (i < s.length && s[i] !== q) i += s[i] === '\\' ? 2 : 1; // a backslash hides the next character
    return i >= s.length ? -1 : s.indexOf(']', i);
  }
  return s.indexOf(']', open);
}

/** The key inside ["..."] or ['...']. Double-quoted keys are written as JSON strings, so "a\"b" is a"b. */
function quotedKey(inner) {
  if (inner[0] === '"') {
    try {
      const key = JSON.parse(inner);
      if (typeof key === 'string') return key;
    } catch {
      // not a JSON string: take what is between the quotes
    }
  }
  return inner.slice(1, -1);
}

function newNode() {
  // slices: [{ range: [from, to], node }], one entry per distinct slice asked for on this array
  return { all: false, children: new Map(), slices: [] };
}

/** One node that asks for everything any of the given nodes asks for. */
function mergeNodes(nodes) {
  if (nodes.length === 1) return nodes[0];
  const out = newNode();
  for (const n of nodes) {
    out.all ||= n.all;
    out.slices.push(...n.slices);
    for (const [key, child] of n.children) {
      out.children.set(key, out.children.has(key) ? mergeNodes([out.children.get(key), child]) : child);
    }
  }
  return out;
}

/** Turns a slice into real start and end positions, the way Array.slice reads them. */
function bounds([from, to], length) {
  const fix = (n) => (n < 0 ? Math.max(length + n, 0) : Math.min(n, length));
  return [fix(from), to === undefined ? length : fix(to)];
}

/** Sets a key as the object's own, even "__proto__", which plain assignment would treat specially. */
function setOwn(obj, key, value) {
  if (key === '__proto__') Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  else obj[key] = value;
}

function hasPath(value, segs, i = 0) {
  if (i === segs.length) return value !== undefined;
  const seg = segs[i];
  if (Array.isArray(value)) {
    if (seg.slice) return hasPath(value.slice(...seg.slice), segs, i + 1) || i + 1 === segs.length;
    return value.some((v) => hasPath(v, segs, i));
  }
  if (seg.slice || value === null || typeof value !== 'object') return false;
  if (seg.key === '*') return Object.values(value).some((v) => hasPath(v, segs, i + 1));
  return Object.hasOwn(value, seg.key) && hasPath(value[seg.key], segs, i + 1);
}

function project(value, node) {
  if (Array.isArray(value)) {
    if (node.all) return value;
    if (!node.slices.length) return value.map((v) => project(v, node));
    // Several slices may be asked for on one array ("items[0].id", "items[2].id", "items[].name").
    // Each element gets everything asked of it; elements nobody asked for are left out.
    const wanted = new Map(); // element position -> which requests cover it
    const add = (i, tag) => (wanted.get(i) ?? wanted.set(i, []).get(i)).push(tag);
    if (node.children.size) for (let i = 0; i < value.length; i++) add(i, -1);
    node.slices.forEach((s, tag) => {
      const [from, to] = bounds(s.range, value.length);
      for (let i = from; i < to; i++) add(i, tag);
    });
    const everyElement = { all: false, children: node.children, slices: [] };
    const merged = new Map();
    const nodeFor = (tags) => {
      const key = tags.join();
      if (!merged.has(key)) merged.set(key, mergeNodes(tags.map((t) => (t === -1 ? everyElement : node.slices[t].node))));
      return merged.get(key);
    };
    return [...wanted.keys()].sort((a, b) => a - b).map((i) => project(value[i], nodeFor(wanted.get(i))));
  }
  if (node.all || value === null || typeof value !== 'object') return value;
  const out = {};
  const any = node.children.get('*'); // "users.*.name": every key of a lookup object
  if (any) {
    // A key can be asked for by name as well ("users.*.name" with "users.u1.age"): it gets both.
    for (const key of Object.keys(value)) {
      const named = key === '*' ? undefined : node.children.get(key);
      setOwn(out, key, project(value[key], named ? mergeNodes([any, named]) : any));
    }
    return out;
  }
  for (const [key, child] of node.children) {
    if (Object.hasOwn(value, key)) setOwn(out, key, project(value[key], child));
  }
  return out;
}

/**
 * Keep only the given paths. The result has the same nesting as the input, with everything else removed.
 * Returns { value, unknown } where unknown lists the paths that matched nothing.
 */
export function pick(value, paths) {
  const root = newNode();
  const unknown = [];
  let matched = 0;
  for (const path of paths) {
    let segs;
    try {
      segs = parsePath(path);
    } catch {
      unknown.push(path);
      continue;
    }
    if (!hasPath(value, segs)) {
      unknown.push(path);
      continue;
    }
    matched++;
    let node = root;
    for (const seg of segs) {
      if (seg.slice) {
        let entry = node.slices.find((s) => s.range[0] === seg.slice[0] && s.range[1] === seg.slice[1]);
        if (!entry) node.slices.push((entry = { range: seg.slice, node: newNode() }));
        node = entry.node;
      } else {
        if (!node.children.has(seg.key)) node.children.set(seg.key, newNode());
        node = node.children.get(seg.key);
      }
    }
    node.all = true;
  }
  return { value: matched ? project(value, root) : undefined, unknown };
}

const NAME = '(?:[A-Za-z_$][\\w$-]{0,39}|\\*)';
const PLAIN_PATH = new RegExp(`^(?:\\[\\])*\\.?${NAME}(?:\\[\\])*(?:\\.${NAME}(?:\\[\\])*)*$`);

/**
 * True for a path made only of short, ordinary names, such as "items[].user.login". Key names come
 * from tool results, which anyone may have written, so only these are repeated in tool descriptions.
 */
export function isPlainPath(path) {
  return typeof path === 'string' && path.length <= 120 && PLAIN_PATH.test(path);
}

/**
 * A stricter test, for names that are shown to the agent in a tool's description: each name at most
 * 24 characters and at most four words. A name long enough to read as a sentence is left out.
 */
export function isShortPath(path) {
  if (!isPlainPath(path)) return false;
  return path.split(/[.[\]]+/).every((name) => name.length <= 24 && (name.match(/[_-]+/g) ?? []).length <= 3);
}

/** Every leaf path in a value, arrays merged into "[]". Used to tell the agent what it can ask for. */
export function listPaths(value, limit = 60) {
  const seen = new Set();
  const walk = (v, prefix, depth = 0) => {
    if (seen.size >= limit) return;
    if (depth > 12 || prefix.length > 500) return void seen.add(prefix); // deep or very long: name it, go no further
    if (Array.isArray(v)) {
      if (v.length === 0) seen.add(`${prefix}[]`);
      for (const item of v.slice(0, 50)) walk(item, `${prefix}[]`, depth + 1);
    } else if (v !== null && typeof v === 'object') {
      const keys = Object.keys(v);
      if (keys.length === 0 && prefix) seen.add(prefix);
      for (const k of keys) {
        const safe = /^[A-Za-z_$][\w$-]*$/.test(k) ? k : `[${JSON.stringify(k)}]`;
        if (safe.length > 200) continue; // a key this long, once written out, is data and not a name worth listing
        walk(v[k], prefix && !safe.startsWith('[') ? `${prefix}.${safe}` : `${prefix}${safe}`, depth + 1);
      }
    } else if (prefix) {
      seen.add(prefix);
    }
  };
  walk(value, '');
  return [...seen].slice(0, limit);
}
