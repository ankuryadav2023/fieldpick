// Remembers the shape of each tool's results between sessions, so the agent can be told the
// field names up front. Stores paths, types and counts only: never values, never the server command.
// A path is saved only when it is made of short, ordinary names, so keys that are really data
// (an email address used as a key, for example) stay out of the file. The file is private to the user.

import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isPlainPath, isShortPath } from './paths.js';

/** "data.data[0:3]._id" and "data.data._id" both become "data.data._id", for matching. */
const bare = (path) => path.replace(/\[[^\]"']*\]/g, '').replace(/^\./, '');

const depth = (path) => (path.match(/\.|\[/g) ?? []).length;

const MAX_PATHS = 2000; // per tool. Results keyed by ids would otherwise grow the file without end.

/** Most asked first, then most often seen, then least nested. Takes [path, entry] pairs. */
const byUse = (a, b) => b[1].asked - a[1].asked || b[1].seen - a[1].seen || depth(a[0]) - depth(b[0]);

/**
 * Keeps a tool's most used paths when it has collected too many: most asked, then most often seen,
 * then most recently seen. A real field name comes back in result after result and so stays; a key
 * that was really an id is seen once and is the first to go.
 */
function trim(paths) {
  const all = Object.entries(paths);
  if (all.length <= MAX_PATHS) return paths;
  const keep = (a, b) => b[1].asked - a[1].asked || b[1].seen - a[1].seen || b[1].last - a[1].last;
  const kept = table();
  for (const [path, p] of all.sort(keep).slice(0, Math.round(MAX_PATHS * 0.8))) kept[path] = p;
  return kept;
}

/** A lookup with no built-in names, so a tool or field called "constructor" or "__proto__" is just a key. */
const table = () => Object.create(null);

/**
 * Rebuilds saved data from scratch, keeping only entries of the expected form. Paths an older
 * version saved but this one would not (keys that are data, such as emails) are dropped.
 */
function clean(loaded) {
  const tools = table();
  let dropped = 0;
  const saved = loaded?.tools;
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const [name, t] of Object.entries(saved)) {
      if (!t || typeof t !== 'object' || !t.paths || typeof t.paths !== 'object') continue;
      const paths = table();
      for (const [path, p] of Object.entries(t.paths)) {
        if (p && typeof p.type === 'string' && isPlainPath(path)) {
          paths[path] = { type: p.type, seen: Number(p.seen) || 0, asked: Number(p.asked) || 0, last: Number(p.last) || 0 };
        }
        else dropped++;
      }
      const count = Object.keys(paths).length;
      const kept = trim(paths);
      if (kept !== paths) dropped += count - Object.keys(kept).length;
      tools[name] = { calls: Number(t.calls) || 0, paths: kept };
    }
  }
  const info = loaded?.server;
  const server = info && typeof info === 'object' ? { name: info.name ?? null, version: info.version ?? null } : null;
  return { data: { server, tools }, dropped };
}

export class ShapeStore {
  constructor(file) {
    this.file = file;
    this.data = { server: null, tools: table() };
    this.mtime = 0;
    this.load();
  }

  load() {
    try {
      const { data, dropped } = clean(JSON.parse(readFileSync(this.file, 'utf8')));
      this.data = data;
      const stat = statSync(this.file);
      this.mtime = stat.mtimeMs;
      // A file from an older version: write it back without the dropped paths, and private.
      if (dropped) this.save();
      else if (stat.mode & 0o077) chmodSync(this.file, 0o600);
    } catch {
      // no file yet, or unreadable: keep what we have
    }
  }

  /** Several chats can run the same server at once. Re-read the file if another copy has written it. */
  refresh() {
    try {
      if (statSync(this.file).mtimeMs !== this.mtime) this.load();
    } catch {
      // nothing saved yet
    }
  }

  /** One file per wrapped server, named by a hash of its command so no secrets end up in the name. */
  static forCommand(command, args, dir = process.env.FIELDPICK_HOME || join(homedir(), '.fieldpick'), ownDir = join(homedir(), '.fieldpick')) {
    const hash = createHash('sha256').update(JSON.stringify([command, ...args])).digest('hex').slice(0, 16);
    try {
      // Our own folder is kept private even if an older version created it open. A folder the user
      // pointed us at may be shared with others, so its permissions are left as they are.
      if (dir === ownDir && statSync(dir).mode & 0o077) chmodSync(dir, 0o700);
    } catch {
      // not there yet: it is created private on the first save
    }
    return new ShapeStore(join(dir, `${hash}.json`));
  }

  setServer(info) {
    if (!info || typeof info !== 'object') return;
    this.data.server = { name: info.name ?? null, version: info.version ?? null };
  }

  /** Merges the paths seen in one result into the tool's saved shape. */
  record(tool, paths) {
    this.refresh();
    const t = (this.data.tools[tool] ??= { calls: 0, paths: table() });
    t.calls++;
    for (const { path, type } of paths) {
      if (!isPlainPath(path)) continue;
      const p = (t.paths[path] ??= { type, seen: 0, asked: 0, last: 0 });
      p.last = t.calls; // which call saw it last, for deciding what to keep
      p.type = [...new Set([...p.type.split('|'), ...type.split('|')])].sort().join('|');
      p.seen++;
    }
    t.paths = trim(t.paths);
    this.save();
  }

  /** Counts which fields agents ask for, so the most useful ones are listed first. */
  asked(tool, fields) {
    this.refresh();
    const t = this.data.tools[tool];
    if (!t) return;
    const wanted = fields.map(bare);
    let changed = false;
    for (const [path, p] of Object.entries(t.paths)) {
      const b = bare(path);
      if (wanted.some((w) => b === w || b.startsWith(`${w}.`))) {
        p.asked++;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /** True when a path the agent asked for has been seen in an earlier result of this tool. */
  has(tool, field) {
    const t = this.data.tools[tool];
    if (!t) return false;
    const w = bare(field);
    return Object.keys(t.paths).some((path) => {
      const b = bare(path);
      return b === w || b.startsWith(`${w}.`);
    });
  }

  /**
   * The saved paths of a tool that are safe to repeat in its description: most asked first, then
   * most often seen, then least nested. Paths with long or unusual key names are left out.
   */
  known(tool, limit = 30) {
    const t = this.data.tools[tool];
    if (!t) return [];
    return Object.entries(t.paths)
      .filter(([path]) => isShortPath(path))
      .sort(byUse)
      .slice(0, limit)
      .map(([path]) => path);
  }

  save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
      this.mtime = statSync(this.file).mtimeMs;
    } catch {
      // saving shapes is a convenience; it must never break a tool call
    }
  }
}
