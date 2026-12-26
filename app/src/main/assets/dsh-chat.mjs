#!/usr/bin/env node
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const args = process.argv.slice(2);
let readOnly = false;
if (args[0] === '--read-only') {
  readOnly = true;
  args.shift();
}
const initialPrompt = args.join(' ').trim();

const paint = (code) => (text) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text);
const dim = paint('2');
const cyan = paint('36');
const red = paint('31');
const yellow = paint('33');

let nextId = 1;
const pending = new Map();
const toolLabels = new Map();
let child;
let sessionId = null;
let running = false;
let closing = false;
let atLineStart = true;
let permission = null;

const rl = readline.createInterface({ input: process.stdin, terminal: false });

function write(message) {
  if (child?.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    write({ id, method, params });
  });
}

function endLine() {
  if (!atLineStart) process.stdout.write('\n');
  atLineStart = true;
}

function showPrompt() {
  if (!sessionId || running || permission || closing) return;
  process.stdout.write(cyan('dsh> '));
  atLineStart = false;
}

function errorText(err) {
  if (!err) return 'unknown error';
  const details = err.data?.details;
  return (details || err.message || JSON.stringify(err)).trim();
}

function sendPrompt(text) {
  if (running || !sessionId) return;
  running = true;
  endLine();
  process.stdout.write('\n');
  request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text }],
  })
    .then((result) => {
      running = false;
      endLine();
      if (result?.stopReason === 'cancelled') process.stdout.write(dim('cancelled') + '\n');
      showPrompt();
    })
    .catch((err) => {
      running = false;
      endLine();
      process.stdout.write(red('error: ' + errorText(err)) + '\n');
      showPrompt();
    });
}

function titleOf(update) {
  const title = (update.title || '').trim();
  if (title) return title.slice(0, 100);
  const kind = update.kind || '';
  const raw = update.rawInput || {};
  const detail = raw.command || raw.path || raw.file_path || raw.url || raw.pattern || '';
  return `${kind || 'tool'}${detail ? ' ' + String(detail).slice(0, 80) : ''}`;
}

function onUpdate(update) {
  const kind = update.sessionUpdate || '';
  if (kind === 'agent_message_chunk') {
    const text = update.content?.type === 'text' ? update.content.text : '';
    if (text) {
      process.stdout.write(text);
      atLineStart = text.endsWith('\n');
    }
    return;
  }
  if (kind === 'tool_call') {
    const label = titleOf(update);
    if (update.toolCallId) toolLabels.set(update.toolCallId, label);
    endLine();
    process.stdout.write(dim('[tool] ' + label) + '\n');
    if (!running) atLineStart = true;
    return;
  }
  if (kind === 'tool_call_update') {
    const id = update.toolCallId;
    if (update.status === 'failed') {
      endLine();
      process.stdout.write(red('[tool failed] ' + (update.title || toolLabels.get(id) || id)) + '\n');
    }
  }
}

function askPermission(message) {
  const params = message.params || {};
  const options = Array.isArray(params.options) ? params.options : [];
  const call = params.toolCall || {};
  const title = call.title || 'tool';
  endLine();
  process.stdout.write(yellow('Permission requested: ') + title + '\n');
  const raw = call.rawInput || {};
  const detail = raw.command || raw.path || raw.file_path || raw.url || call.rawInputText || '';
  if (detail) process.stdout.write(String(detail).slice(0, 400) + '\n');
  const allow = options.find((o) => o.kind === 'allow_once') || options.find((o) => o.kind === 'allow_always');
  const deny = options.find((o) => o.kind === 'reject_once') || options.find((o) => o.kind === 'reject_always');
  if (!allow) {
    write({ id: message.id, result: { outcome: { outcome: 'cancelled' } } });
    showPrompt();
    return;
  }
  permission = { id: message.id, selected: allow.optionId, denied: deny?.optionId ?? null };
  process.stdout.write(cyan('Allow? [y/N] '));
  atLineStart = false;
}

function answerPermission(line) {
  const answer = line.trim().toLowerCase();
  const allow = ['y', 'yes', 'д', 'да', 'true', '1'].includes(answer);
  const result = allow
    ? { outcome: { outcome: 'selected', optionId: permission.selected } }
    : permission.denied
      ? { outcome: { outcome: 'selected', optionId: permission.denied } }
      : { outcome: { outcome: 'cancelled' } };
  write({ id: permission.id, result });
  permission = null;
  endLine();
  if (!running) showPrompt();
}

function handleServerRequest(message) {
  if (message.method === 'session/request_permission') {
    askPermission(message);
    return;
  }
  write({ id: message.id, error: { code: -32601, message: `dsh-chat does not support ${message.method}` } });
}

function finish(code) {
  if (closing) return;
  closing = true;
  try {
    if (sessionId) write({ id: nextId++, method: 'session/close', params: { sessionId } });
  } catch {}
  const done = () => process.exit(code);
  if (child && child.exitCode === null) {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
      setTimeout(done, 150);
    }, 400);
    child.once('exit', () => {
      clearTimeout(timer);
      done();
    });
  } else {
    done();
  }
}

rl.on('line', (line) => {
  if (permission) return answerPermission(line);
  const text = line.trim();
  if (!sessionId || closing) return;
  if (text === '/exit' || text === '/quit') return finish(0);
  if (running) {
    process.stdout.write(dim('still working — Ctrl+C cancels the turn') + '\n');
    return;
  }
  if (!text) {
    showPrompt();
    return;
  }
  sendPrompt(text);
});

rl.on('close', () => finish(0));

process.on('SIGINT', () => {
  if (running && sessionId) {
    write({ method: 'session/cancel', params: { sessionId } });
    endLine();
    process.stdout.write(yellow('^C cancelling…') + '\n');
    return;
  }
  finish(0);
});

child = spawn('dsh', ['--profile', 'acp'], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: {
    ...process.env,
    DSH_PERMISSION_MODE: readOnly ? 'read-only' : 'danger-full-access',
  },
});

child.on('error', (err) => {
  endLine();
  if (err.code === 'ENOENT') {
    process.stderr.write('dsh was not found. Install DeepSeek Harness from Settings > Agents first.\n');
  } else {
    process.stderr.write(`could not start dsh: ${err.message}\n`);
  }
  process.exit(1);
});

let buffer = '';
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.method && message.id !== undefined) {
      handleServerRequest(message);
    } else if (message.method) {
      if (message.method === 'session/update') onUpdate(message.params?.update || {});
    } else if (message.id !== undefined && pending.has(message.id)) {
      const p = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) p.reject(message.error);
      else p.resolve(message.result || {});
    }
  }
});

child.on('exit', (code, signal) => {
  if (closing) return;
  endLine();
  process.stdout.write(red(`dsh exited${signal ? ' by ' + signal : ' with code ' + code}`) + '\n');
  process.exit(code && code !== 0 ? code : 1);
});

process.stdout.write(dim('DeepSeek Harness — interactive chat (ACP). /exit or Ctrl+D to quit.') + '\n');
process.stdout.write(dim(`permissions: ${readOnly ? 'read-only' : 'full access'}`) + '\n');

try {
  await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
  });
  const session = await request('session/new', { cwd: process.cwd(), mcpServers: [] });
  if (!session?.sessionId) throw new Error('session/new returned no sessionId');
  sessionId = session.sessionId;
  if (initialPrompt) sendPrompt(initialPrompt);
  else showPrompt();
} catch (err) {
  process.stderr.write(red('could not start a DSH session: ' + errorText(err)) + '\n');
  process.stderr.write('Set up DSH first in the Linux terminal (run dsh --profile web and configure a model).\n');
  finish(1);
}
