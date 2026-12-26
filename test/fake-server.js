#!/usr/bin/env node
// A tiny MCP server with no dependencies, used by the tests and the agent trial.
// list_tickets returns 120 tickets with a long body each, so the full result is large.
import { createInterface } from 'node:readline';

const people = ['lee', 'sam', 'ana', 'raj'];
const tickets = Array.from({ length: 120 }, (_, i) => ({
  id: `T-${1000 + i}`,
  status: i % 3 === 0 ? 'open' : 'closed',
  priority: ['low', 'medium', 'high'][i % 3],
  assignee: { login: people[i % 4], email: `${people[i % 4]}@example.com`, team: 'support' },
  title: `Customer cannot complete step ${i}`,
  body: `Ticket ${i}. `.padEnd(1500, 'The customer wrote a long message describing the problem in detail. '),
  labels: ['billing', 'urgent'].slice(0, (i % 2) + 1),
  created_at: '2026-12-01T09:14:00Z',
}));

const tools = [
  {
    name: 'list_tickets',
    description: 'List all support tickets.',
    inputSchema: { type: 'object', properties: { status: { type: 'string' }, slim: { type: 'boolean' } }, additionalProperties: false },
  },
  {
    name: 'ticket_stats',
    description: 'Ticket counts, as structured content.',
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object', properties: { total: { type: 'number' }, open: { type: 'number' } }, required: ['total', 'open'] },
  },
  { name: 'motd', description: 'A plain text message.', inputSchema: { type: 'object', properties: {} } },
  { name: 'fail', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'own_fields',
    description: 'Has its own fields argument.',
    inputSchema: { type: 'object', properties: { fields: { type: 'string' } } },
  },
];

function call(name, args) {
  if (name === 'list_tickets') {
    if (args && 'fields' in args) return { isError: true, content: [{ type: 'text', text: 'unexpected argument: fields' }] };
    let items = args?.status ? tickets.filter((t) => t.status === args.status) : tickets;
    if (args?.slim) items = items.map(({ body, ...rest }) => rest);
    return { content: [{ type: 'text', text: JSON.stringify({ total: items.length, items }, null, 2) }] };
  }
  if (name === 'ticket_stats') {
    const s = { total: tickets.length, open: tickets.filter((t) => t.status === 'open').length };
    return { content: [{ type: 'text', text: JSON.stringify(s) }], structuredContent: s };
  }
  if (name === 'motd') return { content: [{ type: 'text', text: 'Hello, this is plain text.' }] };
  if (name === 'own_fields') return { content: [{ type: 'text', text: JSON.stringify({ got: args?.fields ?? null }) }] };
  return { isError: true, content: [{ type: 'text', text: '{"error":"boom","detail":"full detail"}' }] };
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // notification
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-tickets', version: '0.0.1' },
      },
    });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
  } else if (msg.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: msg.id, result: call(msg.params.name, msg.params.arguments) });
  } else if (msg.method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
});
