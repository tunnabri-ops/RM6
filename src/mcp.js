#!/usr/bin/env node
/*
 * RM6 MCP server — newline-delimited JSON-RPC 2.0 over stdio.
 *
 * Tools: rm6_remember, rm6_recall, rm6_learn, rm6_stats.
 * Store file: $RM6_STORE, else ./.rm6.json
 */
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const RM6 = require('./rm6');

const STORE_FILE = process.env.RM6_STORE || path.join(process.cwd(), '.rm6.json');

function loadStore() {
  if (!fs.existsSync(STORE_FILE)) return RM6.createStore();
  return RM6.importJSON(fs.readFileSync(STORE_FILE, 'utf8'));
}

function saveStore(store) {
  fs.writeFileSync(STORE_FILE, RM6.exportJSON(store) + '\n');
}

const TOOLS = [
  {
    name: 'rm6_remember',
    description: 'Store a memory. Near-duplicates merge and strengthen the ' +
      'existing memory; a matching subject supersedes the old fact. ' +
      'Secrets are redacted automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The memory text' },
        type: {
          type: 'string',
          enum: ['fact', 'preference', 'procedure', 'episode']
        },
        tags: { type: 'array', items: { type: 'string' } },
        subject: {
          type: 'string',
          description: 'Stable key, e.g. "project.stack"; a new value supersedes the old'
        },
        importance: { type: 'number', minimum: 0, maximum: 1 }
      },
      required: ['text']
    }
  },
  {
    name: 'rm6_recall',
    description: 'Recall the most relevant active memories for a query, ' +
      'packed into a token budget as a Markdown block ready for a prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        budgetTokens: { type: 'number', description: 'Default 512' },
        limit: { type: 'number', description: 'Default 8' },
        type: {
          type: 'string',
          enum: ['fact', 'preference', 'procedure', 'episode']
        }
      },
      required: ['query']
    }
  },
  {
    name: 'rm6_learn',
    description: 'Extract candidate memories from transcript text ' +
      '("remember that…", "I prefer…", "we decided…"). Questions and ' +
      'secrets are skipped.',
    inputSchema: {
      type: 'object',
      properties: {
        transcript: { type: 'string' }
      },
      required: ['transcript']
    }
  },
  {
    name: 'rm6_stats',
    description: 'Memory counts by type/status, average strength, top tags.',
    inputSchema: { type: 'object', properties: {} }
  }
];

function callTool(name, args) {
  args = args || {};
  const store = loadStore();
  switch (name) {
    case 'rm6_remember': {
      const result = RM6.remember(store, args.text, args);
      saveStore(store);
      return result;
    }
    case 'rm6_recall': {
      const out = RM6.recall(store, args.query || '', args);
      saveStore(store); // persist recall counts
      return out;
    }
    case 'rm6_learn': {
      const added = RM6.learn(store, args.transcript || '');
      saveStore(store);
      return { learned: added.length, memories: added };
    }
    case 'rm6_stats':
      return RM6.stats(store);
    default:
      throw new Error('unknown tool: ' + name);
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function handle(msg) {
  const isNotification = msg.id === undefined || msg.id === null;
  try {
    switch (msg.method) {
      case 'initialize':
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion:
              (msg.params && msg.params.protocolVersion) || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'rm6', version: RM6.VERSION }
          }
        });
        break;
      case 'ping':
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        break;
      case 'tools/list':
        send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
        break;
      case 'tools/call': {
        const params = msg.params || {};
        try {
          const result = callTool(params.name, params.arguments);
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              isError: false
            }
          });
        } catch (err) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: 'Error: ' + err.message }],
              isError: true
            }
          });
        }
        break;
      }
      default:
        if (!isNotification) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'method not found: ' + msg.method }
          });
        }
    }
  } catch (err) {
    if (!isNotification) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: err.message }
      });
    }
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'parse error: ' + err.message }
    });
    return;
  }
  handle(msg);
});
