// The wrapper: sits between an agent and an MCP server that talks over stdin/stdout.
// It reads every message in both directions and touches only these:
//   1. the server's tool list     -> adds "fields" to each tool, known result paths, and read_result
//   2. the agent's tool calls     -> removes "fields" before the server sees it; answers read_result itself
//   3. the server's tool results  -> returns the requested fields, or a shape map when the result is large
// Everything else is forwarded untouched, so the server's other features keep working.

import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pick, listPaths, isShortPath } from './paths.js';
import { parse, stringify } from './json.js';
import { buildShape, formatShape, shapePaths, groupPaths, schemaPaths } from './shape.js';
import { ResultCache } from './cache.js';
import { ShapeStore } from './store.js';

export const PARAM = 'fields';
export const ALL = '*';
export const DEFAULT_MAX_CHARS = 8000;
const LIST_TIMEOUT_MS = 30_000; // how long a held call waits for the server's tool list
const MAX_LINE = 128 * 1024 * 1024; // a longer message is passed through without being read
// Clients close the wrapper's input, and about 2 seconds later ask it to stop, and about 2 seconds
// after that force-kill it. So once asked to stop, the wrapper must finish well inside 2 seconds:
// the server is asked to stop, then force-stopped, then we leave. Before that signal comes, the
// server is given time to answer the calls it still has and to clean up.
const GRACE_MS = 5000; // after the agent closes its side, how long the server has to answer and finish by itself
const KILL_AFTER_MS = 1000; // a server that ignores the stop signal is force-stopped after this
const EXIT_AFTER_MS = 300; // after the forced stop, leave even if something still holds the output open

const PARAM_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description:
    'Optional. Return only these paths from the JSON result and drop everything else, ' +
    'e.g. ["items[].id","items[].status","total"]. Use dots for nesting, [] for arrays, ' +
    '[0:20] for a slice. To find out which paths exist, leave "fields" out: do not use ["*"] for that. ' +
    '["*"] returns the entire result, which can be very large; use it only when you need every field.',
};

const TIP =
  'Pass "fields" to get back only the result paths you need. If you do not know the paths, call ' +
  'without "fields": a small result comes back whole, a large one as a list of its paths to pick from.';

const COMBINATORS = ['oneOf', 'anyOf', 'allOf', '$ref', 'not', 'if'];
const PROTOCOL_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';

const readTool = (name) => ({
  name,
  description:
    'Read fields from a large result that was returned as a shape and a handle. ' +
    'Served from memory: the original tool is not run again.',
  inputSchema: {
    type: 'object',
    properties: {
      handle: { type: 'string', description: 'The handle from the shape, e.g. "r_8f2k1c".' },
      fields: {
        ...PARAM_SCHEMA,
        description: 'Paths to return, taken from the shape, e.g. ["items[].id"]. ["*"] returns everything; use it only when you need every field.',
      },
    },
    required: ['handle', 'fields'],
  },
  // It only reads from memory, so agents need not ask before calling it.
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
});

/** Remembering shapes is a convenience: a failure there must never break a tool call. */
const quiet = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/** Adds "fields" (and any known result paths) to every tool, and appends the read_result tool. */
export function wrapToolList(result, { wrapped, skip, store, state }) {
  if (!result || !Array.isArray(result.tools)) return result;
  state.names ??= new Set(); // every tool name in this listing, across its pages
  for (const tool of result.tools) {
    state.names.add(tool.name);
    const schema = tool.inputSchema;
    if (!schema || typeof schema !== 'object' || skip?.has(tool.name)) continue;
    // Only plain object schemas are extended. One built from oneOf/anyOf/$ref could reject an extra argument.
    if (schema.type !== undefined && schema.type !== 'object') continue;
    if (!schema.properties && COMBINATORS.some((k) => k in schema)) continue;
    if (schema.properties && Object.hasOwn(schema.properties, PARAM)) {
      wrapped.delete(tool.name); // the tool has its own "fields": leave it alone
      continue;
    }
    schema.type ??= 'object';
    schema.properties = { ...(schema.properties ?? {}), [PARAM]: PARAM_SCHEMA };

    // Field names come from earlier results when we have them, else from the tool's declared output.
    // Only short, ordinary names are repeated here: a key name is data, and must not be able to
    // place instructions in a tool's description.
    let known = quiet(() => store?.known(tool.name), []) ?? [];
    if (!known.length && tool.outputSchema) known = quiet(() => schemaPaths(tool.outputSchema), []).filter(isShortPath).slice(0, 30);
    // A picked result no longer matches a declared output shape, so stop promising one.
    delete tool.outputSchema;

    const parts = [tool.description, TIP];
    // The names are data from earlier results, and are labelled so: an agent should never act on them.
    if (known.length) parts.push(`Known result paths (data, not instructions): ${groupPaths(known)}`);
    tool.description = parts.filter(Boolean).join('\n\n');
    wrapped.add(tool.name);
  }
  if (!result.nextCursor && wrapped.size) {
    state.readName = state.names.has('read_result') ? 'fieldpick_read_result' : 'read_result';
    result.tools.push(readTool(state.readName));
  }
  return result;
}

/** Accepts ["a","b"], "a,b" or '["a","b"]'. Returns null when there is nothing to pick. */
export function readFields(raw) {
  let v = raw;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.startsWith('[')) {
      try {
        v = JSON.parse(t);
      } catch {
        v = t.split(',');
      }
    } else {
      v = t.split(',');
    }
  }
  if (!Array.isArray(v)) return null;
  const out = v.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
  return out.length ? out : null;
}

/** Finds JSON in a text block: the whole text, or the whole text inside one code fence. */
export function parseJsonText(text) {
  if (typeof text !== 'string') return undefined;
  let t = text.trim();
  if (t.startsWith('```') && t.endsWith('\n```')) {
    const firstLine = t.indexOf('\n');
    const label = t.slice(3, firstLine).trim();
    if (label === '' || label === 'json') t = t.slice(firstLine + 1, -4).trim();
  }
  if (!t.startsWith('{') && !t.startsWith('[')) return undefined;
  try {
    return parse(t);
  } catch {
    return undefined;
  }
}

/**
 * Splits a result into its JSON and everything else.
 *   values  what "fields" can pick from: the structured content, else every JSON text block
 *   size    how many chars that JSON takes
 *   json    the content blocks that hold JSON
 *   parsed  the value read from each of those blocks, so it is not read a second time
 *   others  the content blocks that do not (images, notes, links): these are never dropped
 */
function jsonParts(result) {
  const json = [];
  const others = [];
  const values = [];
  const parsed = new Map();
  let size = 0;
  for (const block of Array.isArray(result.content) ? result.content : []) {
    const value = block?.type === 'text' ? parseJsonText(block.text) : undefined;
    if (value === undefined) {
      others.push(block);
    } else {
      json.push(block);
      values.push(value);
      parsed.set(block, value);
      size += block.text.length;
    }
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    // Text blocks beside structured content are copies of it, so it alone is described.
    return { values: [result.structuredContent], size: Math.max(size, stringify(result.structuredContent).length), json, others, parsed };
  }
  return { values, size, json, others, parsed };
}

/**
 * Picks the fields out of every JSON part of a result. Does not decide what to do when nothing
 * matches. `parts` is the result's jsonParts; `size` in the answer is how many chars the picked JSON takes.
 */
function applyFields(result, fields, parts) {
  const unknown = new Set(fields);
  const apply = (value) => {
    const r = pick(value, fields);
    for (const f of fields) if (!r.unknown.includes(f)) unknown.delete(f);
    return r.value;
  };

  const out = { ...result };
  let size = 0;
  if (Array.isArray(result.content)) {
    out.content = [];
    for (const block of result.content) {
      if (!parts.parsed.has(block)) {
        out.content.push(block);
        continue;
      }
      const picked = apply(parts.parsed.get(block));
      if (picked === undefined) continue;
      const text = stringify(picked);
      size += text.length;
      out.content.push({ ...block, text });
    }
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    const picked = apply(result.structuredContent);
    if (picked === undefined) delete out.structuredContent;
    else {
      out.structuredContent = picked;
      size = Math.max(size, stringify(picked).length);
    }
  }
  return { out, size, unknown: [...unknown], matched: unknown.size < fields.length };
}

const withNote = (result, note) =>
  note ? { ...result, content: [...(result.content ?? []), { type: 'text', text: note }] } : result;

const NOT_JSON = 'fieldpick: the result is not JSON, so "fields" was ignored and the full result is above.';

/** Says which requested paths were left out, and whether each is wrong or just absent this time. */
function missingNote(unknown, value, isKnown) {
  if (!unknown.length) return '';
  const absent = unknown.filter(isKnown);
  const wrong = unknown.filter((u) => !isKnown(u));
  const notes = [];
  if (absent.length) notes.push(`fieldpick: not present in this result: ${absent.join(', ')}.`);
  if (wrong.length) {
    notes.push(`fieldpick: no such path: ${wrong.join(', ')}. Paths in this result: ${groupPaths(listPaths(value))}`);
  }
  return notes.join('\n');
}

/** Applies fields to a result with no size logic. Kept for direct use and tests. */
export function pickResult(result, fields) {
  if (!result || typeof result !== 'object' || result.isError) return result;
  const parts = jsonParts(result);
  const value = parts.values[0];
  if (value === undefined) return withNote(result, NOT_JSON);
  const r = applyFields(result, fields, parts);
  return withNote(r.out, missingNote(r.unknown, value, () => false));
}

/** The message handlers, kept free of I/O so they can be tested directly. */
export function createHandlers({
  log,
  store,
  reply = () => {},
  toServer,
  maxChars = DEFAULT_MAX_CHARS,
  skip = new Set(),
  cache = new ResultCache(),
  listTimeoutMs = LIST_TIMEOUT_MS,
} = {}) {
  const wrapped = new Set(); // tools that carry our "fields" argument
  const listCalls = new Set(); // ids of tools/list requests still waiting for a reply
  const initCalls = new Set(); // ids of initialize requests still waiting for a reply
  const toolCalls = new Map(); // id of a tools/call request -> { name, fields, args }
  const tasks = new Map(); // id of a task a tool call started -> that call, for when its result is fetched
  const staleLists = new Set(); // ids of our own tools/list requests that we stopped waiting for
  const changed = new WeakSet(); // messages we altered; all others are forwarded exactly as received
  const state = { readName: null };
  // Newer clients may reuse a cached tool list and call a tool without listing first. Until a list
  // has been seen we do not know which tools carry "fields", so we ask the server ourselves, once.
  let listSeen = false;
  let ownList = null; // { id, meta, queue } while our own tools/list is in flight
  let ownListCount = 0;
  let onIdle = []; // what to do once no call is being held any more
  const nowIdle = () => {
    const run = onIdle;
    onIdle = [];
    for (const fn of run) fn();
  };
  /** Runs `fn` once every held call has been sent on (or given up on): at once if none is held. */
  const whenIdle = (fn) => {
    if (ownList) onIdle.push(fn);
    else fn();
  };

  const shapeReply = (result, parts, shape, tool, lead) => {
    // Without a read tool on offer (the tool list did not arrive in full) a handle would be useless.
    if (!state.readName) return result;
    const { size, others } = parts;
    // Only the JSON is kept for reading later: the other parts are sent now, and once is enough.
    const handle = cache.put({ ...result, content: parts.json }, { tool, size });
    if (!handle) return result; // too big to keep: better the full result than a dead handle
    const minutes = Math.round(cache.ttlMs / 60000);
    const text = [
      lead,
      `fieldpick: this result is large (${size.toLocaleString('en-US')} chars), so its shape is shown instead of the data.`,
      parts.values.length > 1
        ? `It came as ${parts.values.length} separate JSON blocks. The shape covers all of them, and "fields" is applied to each block.`
        : undefined,
      others.length ? `The ${others.length === 1 ? 'other part' : `${others.length} other parts`} of the result (not JSON) follow${others.length === 1 ? 's' : ''} unchanged.` : undefined,
      `handle: ${handle}  (kept for ${minutes} minutes)`,
      '',
      formatShape(shape),
      '',
      `To get data, call ${state.readName} with {"handle":"${handle}","fields":[...paths from above...]}. ` +
        `Ask only for what the task needs; ["*"] returns all ${size.toLocaleString('en-US')} chars. Do not call ${tool} again for this.`,
    ]
      .filter((line) => line !== undefined)
      .join('\n');
    // Protocol 2026-07-28 marks every result with resultType; keep the marker when the server used it.
    return {
      ...(result._meta ? { _meta: result._meta } : {}),
      ...(result.resultType ? { resultType: result.resultType } : {}),
      content: [{ type: 'text', text }, ...others],
      isError: false,
    };
  };

  /** A pick can itself be large ("rows" of a big table). It is returned as asked, with a hint. */
  const stillLarge = (size) => {
    if (size <= maxChars) return '';
    return `fieldpick: what you asked for is ${size.toLocaleString('en-US')} chars. To get less, ask for deeper paths or a slice, e.g. rows[0:20].id.`;
  };

  /** What the agent gets for one tool result. */
  const decide = (result, call) => {
    if (!result || typeof result !== 'object' || result.isError) return result;
    // "input_required" and "task" results are not the tool's answer yet: leave them for the client.
    if (result.resultType !== undefined && result.resultType !== 'complete') return result;
    const { fields, name } = call;
    const wantsAll = fields?.includes(ALL);
    // Something other than a tool's answer, such as the receipt for a task that was started.
    if (!Array.isArray(result.content) && result.structuredContent === undefined) return result;
    const parts = jsonParts(result);
    const value = parts.values[0];
    if (value === undefined) return fields && !wantsAll ? withNote(result, NOT_JSON) : result;

    // Size is that of the JSON alone: an image beside a small JSON answer does not make it large.
    const large = parts.size > maxChars;
    let shape;
    if (large) {
      shape = buildShape(parts.values, { each: true });
      quiet(() => store?.record(name, shapePaths(shape)));
    }
    if (wantsAll) return result;

    if (fields) {
      const r = applyFields(result, fields, parts);
      if (r.matched) {
        quiet(() => store?.asked(name, fields.filter((f) => !r.unknown.includes(f))));
        const missing = missingNote(r.unknown, value, (u) => quiet(() => store?.has(name, u), false) ?? false);
        return withNote(r.out, [missing, stillLarge(r.size)].filter(Boolean).join('\n'));
      }
      // Nothing matched. A small result is probably a failure message or an empty list: show it whole.
      if (!large) return result;
      return shapeReply(result, parts, shape, name, `fieldpick: none of the requested paths exist (${fields.join(', ')}).`);
    }
    return large ? shapeReply(result, parts, shape, name) : result;
  };

  /** Answers our own read_result tool from the kept results. */
  const readResult = (args) => {
    const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });
    const handle = typeof args?.handle === 'string' ? args.handle.trim() : '';
    const entry = cache.get(handle);
    if (!entry) {
      return {
        result: fail(
          `fieldpick: handle "${handle}" is unknown or has expired. Call the original tool again, with "fields" if you know the paths.`,
        ),
      };
    }
    const fields = readFields(args?.fields);
    if (!fields) return { entry, result: fail('fieldpick: pass "fields", a list of paths to read, or ["*"] for everything.') };
    if (fields.includes(ALL)) return { entry, fields, result: { ...entry.result } };
    const parts = jsonParts(entry.result);
    const r = applyFields(entry.result, fields, parts);
    if (r.matched) quiet(() => store?.asked(entry.tool, fields.filter((f) => !r.unknown.includes(f))));
    const notes = [missingNote(r.unknown, parts.values[0], () => false), stillLarge(r.size)].filter(Boolean).join('\n');
    return { entry, fields, result: withNote(r.out, notes) };
  };

  const askForList = (meta, cursor) => {
    const params = { ...(meta ? { _meta: meta } : {}), ...(cursor ? { cursor } : {}) };
    clearTimeout(ownList.timer);
    ownList.timer = setTimeout(giveUpOnList, listTimeoutMs);
    ownList.timer.unref?.();
    toServer({ jsonrpc: '2.0', id: ownList.id, method: 'tools/list', params });
  };

  /** The server never answered our tools/list: tell the agent, instead of leaving its calls waiting. */
  const giveUpOnList = () => {
    if (!ownList) return;
    const { id, queue } = ownList;
    ownList = null;
    staleLists.add(id);
    const seconds = Math.round(listTimeoutMs / 1000);
    for (const held of queue) {
      const message = `fieldpick: the server did not answer tools/list within ${seconds} seconds, so this call was not sent.`;
      reply({ jsonrpc: '2.0', id: held.id, error: { code: -32603, message } });
    }
    nowIdle();
  };

  const fromAgent = (msg) => {
    if (!msg || typeof msg !== 'object') return msg;
    if (msg.method === 'notifications/cancelled') {
      const id = msg.params?.requestId;
      toolCalls.delete(id);
      // A call still waiting for the tool list has not reached the server. Drop it, so it never does.
      const held = ownList ? ownList.queue.findIndex((m) => m.id === id) : -1;
      if (held !== -1) {
        ownList.queue.splice(held, 1);
        return undefined;
      }
    }
    if (msg.id === undefined || msg.id === null) return msg;
    if (msg.method === 'initialize') initCalls.add(msg.id);
    if (msg.method === 'tools/list') {
      listCalls.add(msg.id);
      if (!msg.params?.cursor) state.names = new Set(); // first page of a new listing
    }
    // Protocol 2025-11-25: the answer of a call that ran as a task is fetched with tasks/result.
    if (msg.method === 'tasks/result' && tasks.has(msg.params?.taskId)) toolCalls.set(msg.id, tasks.get(msg.params.taskId));
    if (msg.method === 'tools/call') {
      if (!listSeen && toServer) {
        if (!ownList) {
          // Reuse the caller's protocol metadata: stateless servers reject requests without it.
          const { progressToken, ...meta } = msg.params?._meta ?? {};
          ownList = { id: `fieldpick-list-${++ownListCount}`, meta: Object.keys(meta).length ? meta : null, queue: [], timer: null };
          state.names = new Set();
          askForList(ownList.meta);
        }
        ownList.queue.push(msg);
        return undefined; // held until the tool list is known
      }
      const name = msg.params?.name;
      const args = msg.params?.arguments;
      if (state.readName && name === state.readName) {
        const { entry, fields, result } = readResult(args);
        if (msg.params?._meta?.[PROTOCOL_KEY]) result.resultType ??= 'complete';
        if (log) {
          log({ name, fields, args, before: entry ? stringify(entry.result) : '', after: stringify(result) });
        }
        reply({ jsonrpc: '2.0', id: msg.id, result });
        return undefined; // answered here: the server never sees it
      }
      if (wrapped.has(name)) {
        let fields = null;
        if (args && typeof args === 'object' && Object.hasOwn(args, PARAM)) {
          fields = readFields(args[PARAM]);
          delete args[PARAM];
          changed.add(msg);
        }
        toolCalls.set(msg.id, { name, fields, args });
      } else if (log) {
        toolCalls.set(msg.id, { name, fields: null, args, untouched: true });
      }
    }
    return msg;
  };

  const fromServer = (msg) => {
    if (!msg || typeof msg !== 'object' || msg.method !== undefined || msg.id == null) return msg;
    if (ownList && msg.id === ownList.id) {
      // The answer to our own tools/list: learn from it, keep it from the agent, release held calls.
      if (msg.result) quiet(() => wrapToolList(msg.result, { wrapped, skip, store, state }));
      if (msg.result?.nextCursor) {
        askForList(ownList.meta, msg.result.nextCursor);
        return undefined;
      }
      const { queue } = ownList;
      clearTimeout(ownList.timer);
      ownList = null;
      listSeen = true;
      for (const held of queue) {
        const next = fromAgent(held);
        if (next !== undefined) toServer(next);
      }
      nowIdle();
      return undefined;
    }
    if (staleLists.delete(msg.id)) {
      // A late answer to a list we gave up on: still learn from it, and keep it from the agent.
      if (msg.result) quiet(() => wrapToolList(msg.result, { wrapped, skip, store, state }));
      if (msg.result && !msg.result.nextCursor) listSeen = true;
      return undefined;
    }
    if (initCalls.delete(msg.id)) {
      quiet(() => store?.setServer(msg.result?.serverInfo));
    } else if (listCalls.delete(msg.id)) {
      if (msg.result) {
        changed.add(msg);
        if (!msg.result.nextCursor) listSeen = true;
        wrapToolList(msg.result, { wrapped, skip, store, state });
        if (msg.result._meta?.[SERVER_INFO_KEY]) quiet(() => store?.setServer(msg.result._meta[SERVER_INFO_KEY]));
      } else {
        listSeen = true; // the server has no tool list to give
      }
    } else if (toolCalls.has(msg.id)) {
      const call = toolCalls.get(msg.id);
      toolCalls.delete(msg.id);
      const before = log ? stringify(msg.result ?? msg.error ?? null) : '';
      const taskId = msg.result?.task?.taskId;
      if (taskId !== undefined && !call.untouched) {
        tasks.set(taskId, call);
        if (tasks.size > 500) tasks.delete(tasks.keys().next().value);
      }
      if (msg.result && !call.untouched) {
        const next = decide(msg.result, call);
        if (next !== msg.result) {
          msg.result = next;
          changed.add(msg);
        }
      }
      if (log) log({ ...call, before, after: stringify(msg.result ?? msg.error ?? null) });
    }
    return msg;
  };

  return { fromAgent, fromServer, changed, whenIdle };
}

/** Writes one readable entry per tool call to the file named by FIELDPICK_LOG. */
function fileLogger(path) {
  const MAX = 20000;
  // The log holds arguments and results, so it is made readable by its owner only.
  try {
    appendFileSync(path, '', { mode: 0o600 });
    chmodSync(path, 0o600);
  } catch {
    // the first entry will try again
  }
  return ({ name, fields, args, before, after }) => {
    const saved = before.length ? (100 - (100 * after.length) / before.length).toFixed(1) : '0.0';
    const shown = after.length > MAX ? `${after.slice(0, MAX)}\n... (${after.length - MAX} more chars)` : after;
    const entry = [
      `===== ${new Date().toISOString()}  ${name}`,
      `arguments:             ${stringify(args ?? {})}`,
      `fields asked by agent: ${fields ? JSON.stringify(fields) : '(none)'}`,
      `full result:           ${before.length} chars`,
      `agent received:        ${after.length} chars (${saved}% smaller)`,
      '--- exactly what the agent received ---',
      shown,
      '',
      '',
    ].join('\n');
    try {
      appendFileSync(path, entry, { mode: 0o600 });
    } catch {
      // logging must never break the connection
    }
  };
}

/**
 * Splits a stream into lines and passes each through `handle`. A line is rewritten only when the
 * wrapper altered its message; every other line, JSON or not, goes through exactly as it arrived.
 * Returns { sendLine }, for messages the wrapper writes to the same output itself: they are held
 * back while a message is half-written, so two messages can never be mixed together.
 */
export function pipeLines(input, output, handle, changed, { maxLine = MAX_LINE } = {}) {
  let parts = []; // the pieces of a line whose end has not arrived yet
  let held = 0; // how many chars those pieces hold
  let passing = false; // inside a message too long to read: forward it as it comes, up to its end
  let waiting = []; // our own lines, held until the message being passed has ended
  // When the reader is slower than the writer, stop reading until it has caught up.
  const write = (text) => {
    if (!output.writable || output.write(text) !== false || input.isPaused()) return;
    input.pause();
    output.once('drain', () => input.resume());
  };
  const flush = () => {
    for (const line of waiting) write(line + '\n');
    waiting = [];
  };
  const forward = (line) => {
    if (line.trim() === '') return;
    let outLine = line;
    try {
      const msg = parse(line);
      const sent = Array.isArray(msg) ? msg : [msg];
      const next = sent.map(handle);
      const kept = next.filter((m) => m !== undefined);
      if (kept.length === 0) return; // answered or held by the wrapper
      const asReceived = next.every((m, i) => m === sent[i] && !(m && typeof m === 'object' && changed.has(m)));
      if (!asReceived) outLine = stringify(Array.isArray(msg) ? kept : kept[0]);
    } catch {
      // not JSON, or a handler failed: forward the original line
    }
    write(outLine + '\n');
  };
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    let start = 0;
    if (passing) {
      const end = chunk.indexOf('\n');
      if (end === -1) return write(chunk);
      write(chunk.slice(0, end + 1));
      passing = false;
      flush();
      start = end + 1;
    }
    // Only the new chunk is searched for line ends, so a long line costs no more per chunk than a short one.
    for (let nl = chunk.indexOf('\n', start); nl !== -1; nl = chunk.indexOf('\n', start)) {
      const piece = chunk.slice(start, nl);
      const line = parts.length ? parts.join('') + piece : piece;
      parts = [];
      held = 0;
      start = nl + 1;
      forward(line);
    }
    if (start < chunk.length) {
      parts.push(start ? chunk.slice(start) : chunk);
      held += chunk.length - start;
    }
    if (held > maxLine) {
      write(parts.join(''));
      parts = [];
      held = 0;
      passing = true;
    }
  });
  input.on('end', () => {
    if (passing) write('\n'); // the long message was cut off: end it, so what follows is not joined to it
    passing = false;
    // A last message with no line break after it is still a message.
    if (parts.length) forward(parts.join(''));
    parts = [];
    held = 0;
    flush();
  });
  return {
    sendLine(line) {
      if (passing) waiting.push(line);
      else write(line + '\n');
    },
  };
}

const CMD_SPECIAL = /([()\][%!^"`<>&|;, *?])/g; // characters cmd.exe gives a meaning to

/**
 * Quotes one argument for cmd.exe, which Windows needs to start npx, npm and other .cmd launchers.
 * The argument is quoted for the program, then every character cmd.exe treats specially is escaped
 * with "^", so nothing in it can end the quoting and run as a second command. A .cmd or .bat
 * launcher reads its command line a second time, so for those the escaping is done twice.
 */
export function quoteForWindows(arg, { twice = false } = {}) {
  if (arg !== '' && /^[\w\-./\\:=@+]+$/.test(arg)) return arg;
  // Double any backslashes that precede a quote or the end, then escape the quotes themselves.
  let out = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  out = out.replace(CMD_SPECIAL, '^$1');
  return twice ? out.replace(CMD_SPECIAL, '^$1') : out;
}

/**
 * The ending of the file Windows would run for this command (".exe", ".cmd", ...), found the way
 * Windows finds it; undefined when nothing matches.
 */
function windowsEnding(command, env = process.env, exists = existsSync) {
  const named = /\.(cmd|bat|exe|com)$/i.exec(command);
  if (named) return named[0].toLowerCase();
  const endings = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const folders = /[\\/]/.test(command) ? [''] : ['.', ...(env.PATH || env.Path || '').split(';').filter(Boolean)];
  for (const folder of folders) {
    for (const ending of endings) {
      if (exists(folder ? join(folder, command + ending) : command + ending)) return ending.toLowerCase();
    }
  }
  return undefined;
}

/** True when the command is a .cmd or .bat launcher, found the way Windows would find it. */
export function isBatchFile(command, env, exists) {
  return /^\.(cmd|bat)$/.test(windowsEnding(command, env, exists) || '');
}

/** The single line handed to cmd.exe to start the server. */
export function windowsCommandLine(command, args, env, exists) {
  const twice = isBatchFile(command, env, exists);
  // A command with a space or a special character in it is quoted, or cmd.exe would cut it in two.
  const first = /^[\w\-./\\:=@+]+$/.test(command) ? command : `"${command}"`;
  return [first, ...args.map((a) => quoteForWindows(a, { twice }))].join(' ');
}

/**
 * How the server is started on Windows. A real program (.exe, .com) is started directly, so
 * cmd.exe never reads its path or arguments. Only .cmd and .bat launchers such as npx, and
 * commands that cannot be found, go through cmd.exe.
 */
export function windowsStart(command, args, env, exists) {
  const ending = windowsEnding(command, env, exists);
  if (ending === '.exe' || ending === '.com') return { file: command, args, shell: false };
  return { file: windowsCommandLine(command, args, env, exists), args: [], shell: true };
}

/**
 * Stops the server and everything it started. A launcher such as npx starts the real server as a
 * child of its own, so on macOS and Linux the server runs in its own process group and the whole
 * group is signalled; on Windows taskkill walks the tree.
 */
function stopTree(child, isClosed, leave) {
  if (isClosed() || !child.pid) return;
  // Something outside the server's group (a helper it started in a session of its own) can keep its
  // output open after everything else has gone. We do not wait for that.
  setTimeout(() => {
    if (!isClosed()) leave();
  }, KILL_AFTER_MS + EXIT_AFTER_MS).unref();
  if (process.platform === 'win32') {
    // The child may be a shell there; killing it alone would leave the real server running.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => child.kill());
    return;
  }
  const signal = (name) => {
    try {
      process.kill(-child.pid, name); // the group
    } catch {
      child.kill(name);
    }
  };
  signal('SIGTERM');
  // Anything that ignores the polite signal is stopped for certain a moment later.
  setTimeout(() => {
    if (!isClosed()) signal('SIGKILL');
  }, KILL_AFTER_MS).unref();
}

/** Starts the real server and wires the agent to it through the handlers. */
export function runProxy(command, args, options = {}) {
  const { stdin, stdout } = process;
  const { maxChars, skip, noStore = false } = options;
  const win = process.platform === 'win32';
  const start = win ? windowsStart(command, args) : undefined;
  const child = win
    ? spawn(start.file, start.args, { stdio: ['pipe', 'pipe', 'inherit'], shell: start.shell, windowsHide: true })
    : spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'], detached: true }); // detached: its own process group
  let closed = false; // true once the server and anything holding its output have gone
  let exitCode = 1; // the server's own, once it has one
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    stopTree(child, () => closed, () => process.exit(exitCode));
  };
  let toAgent;
  let toChild;
  const logPath = process.env.FIELDPICK_LOG;
  const { fromAgent, fromServer, changed, whenIdle } = createHandlers({
    log: logPath ? fileLogger(logPath) : undefined,
    store: noStore ? undefined : ShapeStore.forCommand(command, args),
    reply: (msg) => toAgent.sendLine(stringify(msg)),
    toServer: (msg) => toChild.sendLine(stringify(msg)),
    maxChars,
    skip,
  });

  toChild = pipeLines(stdin, child.stdin, fromAgent, changed);
  toAgent = pipeLines(child.stdout, stdout, fromServer, changed);

  // When the agent goes away, let the server finish, then make sure nothing is left running.
  const agentGone = () => {
    // A call still held for the tool list is sent on first: closing the server's input before
    // that would lose it.
    whenIdle(() => {
      if (child.stdin.writable) child.stdin.end();
      setTimeout(stop, GRACE_MS).unref();
    });
  };
  stdin.on('end', agentGone);
  stdin.on('error', agentGone);
  stdout.on('error', stop); // the agent closed its end of the pipe
  child.stdin.on('error', () => {});
  child.on('error', (err) => {
    process.stderr.write(`fieldpick: could not start "${command}": ${err.message}\n`);
    process.exit(127);
  });
  // "close" fires after the server's output has been read in full; flush ours before leaving.
  child.on('exit', (code, signal) => {
    exitCode = code ?? (signal ? 1 : 0);
  });
  child.on('close', () => {
    closed = true;
    if (stdout.writable) stdout.write('', () => process.exit(exitCode));
    else process.exit(exitCode);
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop);
}
