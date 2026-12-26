# fieldpick

Put it in front of any MCP server. Every tool gains an optional `fields` argument, and when an agent
uses it, only those fields of the JSON result reach the agent. Large results come back as a list of
their paths, so the agent picks what it needs before any data enters its context.

No dependencies. Works with any MCP client and any server started by a command. Needs Node.js 18 or later.

```
list_tickets, no wrapper:      231,352 chars reach the agent
list_tickets, with fieldpick:      940 chars reach the agent
```

(Measured on the test server in `test/fake-server.js`, with the agent asking for ticket ids and titles.)

## Install

Nothing to install. Put `npx -y fieldpick --` in front of the command that starts your server:

```
before:  npx -y some-mcp-server
after:   npx -y fieldpick -- npx -y some-mcp-server
```

A hosted server (one you reach by URL) goes through [`mcp-remote`](https://www.npmjs.com/package/mcp-remote):

```
npx -y fieldpick -- npx -y mcp-remote https://example.com/mcp
```

### Claude Code

```
claude mcp add tickets -- npx -y fieldpick -- npx -y some-mcp-server
```

### Cursor, Claude Desktop, Windsurf and other clients with a JSON config

```json
{
  "mcpServers": {
    "tickets": {
      "command": "npx",
      "args": ["-y", "fieldpick", "--", "npx", "-y", "some-mcp-server"]
    }
  }
}
```

VS Code uses the same entry under `"servers"` in `.vscode/mcp.json`.

### Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.tickets]
command = "npx"
args = ["-y", "fieldpick", "--", "npx", "-y", "some-mcp-server"]
```

### Your own agent

Start `fieldpick -- <server command>` wherever you start the server today. It speaks the same MCP
stdio protocol, so the official SDK clients and any other stdio client work unchanged.

## What the agent sees

Each tool gets one more optional argument, `fields`, and one tool is added, `read_result`.

| The agent sends | It gets back |
| --- | --- |
| `fields: ["items[].id", "total"]` | only those paths, with the original nesting |
| no `fields`, small result | the result, unchanged |
| no `fields`, large result | a list of the result's paths and a handle |
| `fields: ["*"]` | the full result, whatever its size |

A large result (over 8,000 characters) looks like this:

```
fieldpick: this result is large (35,438 chars), so its shape is shown instead of the data.
handle: r_d91c4e  (kept for 5 minutes)

entities[]  (40 items)
  name: string "person0"
  entityType: string "person"
  observations[]: string "likes long detailed observations likes l…"
```

The agent then calls `read_result` with the handle and the paths it wants. That is answered from
memory, so the real tool runs once.

## Paths

| Path | Meaning |
| --- | --- |
| `total` | a top-level key |
| `items[].id` | `id` of every element (`items.id` also works) |
| `items[].assignee.login` | nested keys |
| `items[0:20].id` | a slice; `items[3]` is one element, `items[-1]` the last |
| `items[0].id`, `items[2].id` | several slices of one array: each element returns everything asked of it |
| `a["odd.key"]` | keys containing dots or brackets |
| `users.*.name` | every key of an object (can be combined with a named key: `users.u1.age`) |
| `*` | the full result |

## What it remembers

After a large result, fieldpick saves that tool's path names and types in `~/.fieldpick/`. In later
sessions those paths appear in the tool's description, so the agent can send `fields` on its first call.

- It saves path names and types only. It never saves values, and never the server command.
- A path is saved only when it is made of short, ordinary names. Keys that are really data, such as
  an email address used as a key, are not saved. A short plain id used as a key (`u123`) still can be.
- The folder and its files are readable by your user only. So is the log file. A folder or file made
  by an older version is closed, and cleaned of paths this version would not save, the next time
  fieldpick starts.
- "Short, ordinary" means letters, digits, `_`, `-` and `$`, at most 40 characters. Key names come
  from tool results, so a tool's description only ever repeats names of at most 24 characters and
  four words, under the label "data, not instructions".
- `--no-store` turns this off. `FIELDPICK_HOME=<dir>` moves the folder. Files written there are
  private, but the permissions of a folder you choose yourself are left as they are.
- Each tool keeps at most 2,000 saved paths: the most asked for, most often seen and most recent.
- Results themselves stay in memory for 5 minutes and are never written to disk.

## Options

```
fieldpick [options] -- <server command>
  --max-chars <n>   size above which a result becomes a shape and a handle (default 8000)
  --skip <tool>     leave this tool untouched (repeatable)
  --no-store        do not save shapes between sessions
  --version         print the version
FIELDPICK_LOG=<file>  log every tool call and exactly what the agent received
```

The log file contains real tool results. Use it for checking, and delete it afterwards.

## What it leaves alone

- small results without `fields`
- error results
- results that are not JSON (a short note says `fields` was ignored)
- images, notes and other blocks that are not JSON: they are passed on even when the JSON beside them
  is replaced by a shape
- numbers: large integers such as `1234567890123456789` keep every digit
- every message it does not need to change, which is forwarded byte for byte
- tools that already have their own `fields` argument
- tools whose input is not a plain object schema
- results that are not final yet (a task handle, or a request for more input)
- every other MCP message (prompts, resources, notifications)

A wrong path returns a note listing the paths the result does have. If no requested path matches a
small result, the result is passed whole, since it is probably a failure message or an empty list.

## Compatibility

- **Protocol:** works with servers and clients that use the `initialize` handshake (up to 2025-11-25)
  and with the handshake-free 2026-07-28 revision, including clients that call a tool without
  listing tools first.
- **Systems:** macOS, Linux and Windows. On Windows a program (`.exe`) is started directly, and
  launchers such as `npx` (`.cmd`, `.bat`) run through `cmd.exe`, so both work as written, also
  when the path has a space in it. Do not rely on `%NAME%` being expanded inside
  an argument: put values the server needs in the `env` part of your config.
- **Tool descriptions:** each tool's description grows by one or two sentences. A tool's
  `outputSchema` is turned into a list of paths in the description and then removed, because a
  picked result no longer matches it.

## Limits

- Only JSON results are trimmed. Plain text, Markdown and images pass through whole.
- A key name longer than 200 characters is shown cut short in a shape, and nothing is listed
  beneath a path longer than 500 characters. Such data can be read with its parent, but not asked
  for by name.
- A pick is returned as asked, even when it is large (`["rows"]` of a big table). A short hint is
  added telling the agent how to ask for less.
- A call that runs as a task (protocol 2025-11-25) is trimmed when its result is fetched with
  `tasks/result`. Task results in protocol 2026-07-28 are passed through whole.
- A single message over 128 million characters is passed through without being read.
- If the server does not answer `tools/list` within 30 seconds, calls waiting for it get an error.
- The agent decides whether to use `fields`. Most do when the result is large; none are forced to.
- It reduces how much text reaches the agent. It does not reduce how many calls the agent makes.

## Development

```
npm test
```

`src/paths.js` picks fields, `src/shape.js` builds the path lists, `src/cache.js` holds results by
handle, `src/store.js` saves shapes, `src/proxy.js` is the wrapper.

## License

MIT
