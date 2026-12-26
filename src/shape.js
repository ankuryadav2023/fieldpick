// Shape maps: a short description of what a JSON value contains, built by walking it once.
// Nothing here knows about MCP.

import { isBigNumber, bigNumberText } from './json.js';

const SECRET_KEY = /pass(word)?|secret|token|api[-_]?key|authorization|credential/i;
const PLAIN_KEY = /^[A-Za-z_$][\w$-]*$/;
const WIDE_OBJECT = 25; // a lookup table ("users.*") needs more keys than this, all holding similar objects
const HEAVY = 200; // average chars per value above which a field is flagged as heavy

const LONG_KEY = 200; // a key name that takes more room than this, once written out, is shown cut short
const LONG_PATH = 500; // nothing is listed beneath a path longer than this

/**
 * A key name of thousands of characters would be repeated in the path of every field under it,
 * which is slow to build and makes the shape as large as the data. It is shown by its first
 * characters and its length instead. Such a path is a description only: it cannot be asked for.
 */
function shortKey(key) {
  // Characters that are written as escapes (control characters) take six times the room, so the
  // start of the key is shown only when it stays short once written out.
  const start = key.slice(0, 40);
  const shown = JSON.stringify(start).length <= 60 ? start : '';
  return `${shown}… (${key.length.toLocaleString('en-US')} chars)`;
}

function join(path, key) {
  if (key === '*') return path ? `${path}.*` : '*';
  if (PLAIN_KEY.test(key) && key.length <= LONG_KEY) return path ? `${path}.${key}` : key;
  const quoted = JSON.stringify(key);
  return `${path}[${quoted.length > LONG_KEY ? JSON.stringify(shortKey(key)) : quoted}]`;
}

/**
 * True for objects used as lookup tables, e.g. { "u123": {...}, "u456": {...} }: many keys, every
 * value an object, and those objects share most of their keys. A record with many fields is not one.
 */
function isLookup(obj, keys) {
  if (keys.length <= WIDE_OBJECT) return false;
  let first = null;
  let similar = 0;
  for (const k of keys) {
    const v = obj[k];
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const inner = Object.keys(v);
    first ??= new Set(inner);
    const shared = inner.filter((x) => first.has(x)).length;
    if (shared * 2 >= Math.max(inner.length, first.size)) similar++;
  }
  return similar >= keys.length * 0.8;
}

/** Splits a leaf path into the container it sits in and its name there. "a.b[].c" -> ["a.b[]", "c"] */
function splitLeaf(path) {
  let core = path;
  let tail = '';
  while (core.endsWith('[]')) {
    core = core.slice(0, -2);
    tail += '[]';
  }
  if (core.endsWith('"]')) {
    const cut = core.lastIndexOf('["');
    return [core.slice(0, cut), core.slice(cut) + tail];
  }
  const dot = core.lastIndexOf('.');
  if (dot === -1) return ['', core + tail];
  const [parent, name] = [core.slice(0, dot), core.slice(dot + 1)];
  return [parent, name + tail];
}

/**
 * Walks a value and records, for every leaf path: its types, how often it appears, one example
 * and its size. Rows of an array are merged into one "[]" entry. With `each`, the value is a list
 * of separate results that are described together, as if they were rows.
 */
export function buildShape(value, { maxDepth = 10, each = false } = {}) {
  const leaves = new Map(); // path -> { types, seen, chars, example }
  const objects = new Map(); // path -> how many objects were seen there
  const arrays = new Map(); // path -> { count, items }
  const filled = new Set(); // paths of arrays that had at least one element somewhere

  const leaf = (path, type, v, key) => {
    let e = leaves.get(path);
    if (!e) leaves.set(path, (e = { types: new Set(), seen: 0, chars: 0, example: undefined }));
    e.types.add(type);
    e.seen++;
    e.chars += typeof v === 'string' ? v.length : (JSON.stringify(v) ?? '').length;
    if (e.example === undefined && v !== null && v !== '' && typeof v !== 'object') {
      e.example = key && SECRET_KEY.test(key) ? '***' : isBigNumber(v) ? exactNumber(v) : v;
    }
  };

  const walk = (v, path, depth, key) => {
    if (Array.isArray(v)) {
      const a = arrays.get(path) ?? arrays.set(path, { count: 0, items: 0 }).get(path);
      a.count++;
      a.items += v.length;
      if (depth >= maxDepth || path.length > LONG_PATH) return leaf(path, 'array', v, key);
      if (v.length === 0) return leaf(path, 'empty array', v, key);
      filled.add(path);
      for (const item of v) walk(item, `${path}[]`, depth + 1, key);
    } else if (v !== null && typeof v === 'object') {
      objects.set(path, (objects.get(path) ?? 0) + 1);
      const keys = Object.keys(v);
      // Deep nesting, or a path already very long, is described as one field and not walked into.
      if (depth >= maxDepth || path.length > LONG_PATH) return leaf(path, 'object', v, key);
      if (keys.length === 0) return leaf(path, 'empty object', v, key);
      const wide = isLookup(v, keys);
      for (const k of keys) walk(v[k], join(path, wide ? '*' : k), depth + 1, k);
    } else {
      leaf(path || '(value)', v === null ? 'null' : isBigNumber(v) ? 'number' : typeof v, v, key);
    }
  };
  for (const root of each ? value : [value]) walk(root, '', 0, '');

  // An array that is empty in some rows and filled in others is described by its filled rows.
  for (const path of filled) {
    if (leaves.get(path)?.types.has('empty array')) leaves.delete(path);
  }
  return { leaves, objects, arrays };
}

/** A number too large for JavaScript, in a form that prints with all its digits. */
function exactNumber(v) {
  const text = bigNumberText(v);
  return /^-?\d+$/.test(text) ? BigInt(text) : Number(text);
}

/** The paths and types of a shape, for saving to disk. No values. */
export function shapePaths(shape) {
  return [...shape.leaves].map(([path, e]) => ({ path, type: [...e.types].sort().join('|') }));
}

function showExample(v) {
  if (v === undefined) return '';
  if (typeof v !== 'string') return ` ${v}`;
  return ` ${JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v)}`;
}

/** Prints a shape as indented text, one line per field, fields grouped under their container. */
export function formatShape(shape, { maxLines = 80 } = {}) {
  const groups = new Map();
  for (const [path, e] of shape.leaves) {
    const [parent, name] = splitLeaf(path);
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push({ name, e });
  }

  // Shallow containers first: when a result is too big to list in full, the top-level fields survive.
  const depth = (path) => (path.match(/\.|\[/g) ?? []).length;
  const ordered = [...groups].sort((a, b) => depth(a[0]) - depth(b[0]));

  const lines = [];
  const skipped = [];
  for (const [parent, fields] of ordered) {
    if (lines.length + Math.min(fields.length, 3) + 1 > maxLines) {
      skipped.push(`${parent || '(top level)'} (${fields.length})`);
      continue;
    }
    let indent = '';
    if (parent) {
      let header = parent;
      if (parent.endsWith('[]')) {
        const a = shape.arrays.get(parent.slice(0, -2));
        if (a) header += a.count === 1 ? `  (${a.items} items)` : `  (about ${Math.round(a.items / a.count)} items each)`;
      }
      lines.push(header);
      indent = '  ';
    }
    const rows = shape.objects.get(parent) ?? 0;
    let cut = 0;
    for (const { name, e } of fields) {
      if (lines.length >= maxLines) {
        cut++;
        continue;
      }
      let line = `${indent}${name}: ${[...e.types].sort().join('|')}${showExample(e.example)}`;
      if (!name.endsWith('[]') && rows > 1 && e.seen < rows) line += `  (in ${e.seen} of ${rows})`;
      const avg = Math.round(e.chars / e.seen);
      if (avg > HEAVY) line += `  (~${avg.toLocaleString('en-US')} chars each)`;
      lines.push(line);
    }
    if (cut) lines.push(`${indent}… ${cut} more fields not shown`);
  }
  if (skipped.length) {
    const shown = skipped.slice(0, 25).join(', ');
    const more = skipped.length > 25 ? `, and ${skipped.length - 25} more` : '';
    lines.push(`Not listed, nested deeper (field count): ${shown}${more}. Read one of these paths to see inside it.`);
  }
  return lines.join('\n');
}

/** A compact one-line list: ["a.b[].x","a.b[].y","total"] -> "total; a.b[]: x, y" */
export function groupPaths(paths, limit = 60) {
  const groups = new Map();
  for (const path of paths.slice(0, limit)) {
    const [parent, name] = splitLeaf(path);
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(name);
  }
  const parts = [];
  if (groups.has('')) parts.push(groups.get('').join(', '));
  for (const [parent, names] of groups) if (parent) parts.push(`${parent}: ${names.join(', ')}`);
  let out = parts.join('; ');
  if (paths.length > limit) out += `; +${paths.length - limit} more`;
  return out;
}

/** Leaf paths described by a JSON Schema (a tool's declared output), in the same notation. */
export function schemaPaths(schema, limit = 60) {
  const out = [];
  const walk = (s, path, depth) => {
    if (!s || typeof s !== 'object' || out.length >= limit || depth > 6) return;
    if (s.properties && typeof s.properties === 'object') {
      for (const [k, child] of Object.entries(s.properties)) walk(child, join(path, k), depth + 1);
    } else if (s.items && typeof s.items === 'object') {
      walk(s.items, `${path}[]`, depth + 1);
    } else if (path) {
      out.push(path);
    }
  };
  walk(schema, '', 0);
  return out;
}
