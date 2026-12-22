#!/usr/bin/env node
'use strict';
// A language server for tests, spoken to as editors do (JSON-RPC with Content-Length headers). It knows a
// tiny language: "function name" defines a name, "uses name" needs one defined in some file of the project,
// a line with ERROR is an error and one with WARN a warning. FAKE_LSP_LOG names a file where it writes what
// it was asked, one method a line. With FAKE_LSP_PULL it gives diagnostics only when asked, as TypeScript 7 does;
// with FAKE_LSP_CHANGES it sends a file's diagnostics only when they changed, as many servers do.
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');

let root = process.cwd();
const open = new Map();
// In the sandbox the log's folder may not be there: the server goes on without it.
const log = method => { try { if (process.env.FAKE_LSP_LOG) { fs.appendFileSync(process.env.FAKE_LSP_LOG, method + '\n'); } } catch { /* not writable here */ } };

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8');
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

/** The project's source files, with the text the editor has open in place of the disk's. */
function files() {
  const found = new Map();
  const walk = folder => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) { walk(full); }
      else if (entry.isFile() && /\.(ts|js)$/.test(entry.name)) { found.set(pathToFileURL(full).href, fs.readFileSync(full, 'utf8')); }
    }
  };
  walk(root);
  for (const [uri, doc] of open) { found.set(uri, doc.text); }
  return found;
}

const defined = () => {
  const names = new Set();
  for (const text of files().values()) { for (const match of text.matchAll(/function (\w+)/g)) { names.add(match[1]); } }
  return names;
};

const pull = !!process.env.FAKE_LSP_PULL;

function diagnosticsOf(uri) {
  const doc = open.get(uri);
  const names = defined();
  const diagnostics = [];
  doc.text.split('\n').forEach((line, index) => {
    const at = (column, length) => ({ start: { line: index, character: column }, end: { line: index, character: column + length } });
    if (line.includes('ERROR')) { diagnostics.push({ range: at(line.indexOf('ERROR'), 5), severity: 1, source: 'fake', code: 1001, message: 'found ERROR' }); }
    if (line.includes('WARN')) { diagnostics.push({ range: at(line.indexOf('WARN'), 4), severity: 2, source: 'fake', message: 'found WARN' }); }
    for (const match of line.matchAll(/uses (\w+)/g)) {
      if (!names.has(match[1])) { diagnostics.push({ range: at(match.index + 5, match[1].length), severity: 1, source: 'fake', code: 2304, message: `Cannot find name '${match[1]}'.` }); }
    }
  });
  return diagnostics;
}

const sent = new Map();
function publish(uri) {
  const diagnostics = diagnosticsOf(uri);
  if (process.env.FAKE_LSP_CHANGES && sent.get(uri) === JSON.stringify(diagnostics)) { return; }
  sent.set(uri, JSON.stringify(diagnostics));
  send({ method: 'textDocument/publishDiagnostics', params: { uri, version: open.get(uri).version, diagnostics } });
}

/** The word at a position of a file. */
function wordAt(uri, position) {
  const text = open.get(uri)?.text ?? fs.readFileSync(fileURLToPath(uri), 'utf8');
  const line = text.split('\n')[position.line] ?? '';
  let start = position.character, end = position.character;
  while (start > 0 && /\w/.test(line[start - 1])) { start--; }
  while (end < line.length && /\w/.test(line[end])) { end++; }
  return line.slice(start, end);
}

/** Every place a word is, in every file. */
function places(word) {
  const found = [];
  for (const [uri, text] of files()) {
    text.split('\n').forEach((line, index) => {
      for (const match of line.matchAll(new RegExp(`\\b${word}\\b`, 'g'))) {
        found.push({ uri, range: { start: { line: index, character: match.index }, end: { line: index, character: match.index + word.length } } });
      }
    });
  }
  return found;
}

function answer(method, params) {
  switch (method) {
    case 'initialize':
      root = params.rootUri ? fileURLToPath(params.rootUri) : root;
      if (params.processId !== null) { throw new Error('a process id was given'); }
      return { capabilities: { textDocumentSync: 1, definitionProvider: true, referencesProvider: true, hoverProvider: true, documentSymbolProvider: true, renameProvider: true,
        ...(pull ? { diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false } } : {}) } };
    case 'textDocument/diagnostic': return { kind: 'full', items: diagnosticsOf(params.textDocument.uri) };
    case 'shutdown': return null;
    case 'textDocument/definition': {
      const word = wordAt(params.textDocument.uri, params.position);
      return places(word).filter(place => (files().get(place.uri) ?? '').split('\n')[place.range.start.line].includes(`function ${word}`));
    }
    case 'textDocument/references': return places(wordAt(params.textDocument.uri, params.position));
    case 'textDocument/hover': {
      const word = wordAt(params.textDocument.uri, params.position);
      return defined().has(word) ? { contents: { kind: 'markdown', value: '```ts\nfunction ' + word + '(): void\n```\nA function of the project.' } } : null;
    }
    case 'textDocument/documentSymbol': {
      const symbols = [];
      (open.get(params.textDocument.uri)?.text ?? '').split('\n').forEach((line, index) => {
        const match = /function (\w+)/.exec(line);
        if (match) {
          const range = { start: { line: index, character: 0 }, end: { line: index, character: line.length } };
          symbols.push({ name: match[1], kind: 12, range, selectionRange: range });
        }
      });
      return symbols;
    }
    case 'textDocument/rename': {
      const changes = {};
      for (const place of places(wordAt(params.textDocument.uri, params.position))) {
        (changes[place.uri] ??= []).push({ range: place.range, newText: params.newName });
      }
      return { changes };
    }
    default: throw new Error(`unknown method ${method}`);
  }
}

function notice(method, params) {
  if (method === 'exit') { process.exit(0); }
  if (method === 'textDocument/didOpen') {
    open.set(params.textDocument.uri, { version: params.textDocument.version, text: params.textDocument.text });
  } else if (method === 'textDocument/didChange') {
    open.set(params.textDocument.uri, { version: params.textDocument.version, text: params.contentChanges.at(-1).text });
  } else { return; }
  if (pull) { return; }
  // As servers do: every open file again, since a change can break the files that use it.
  setTimeout(() => { for (const uri of open.keys()) { publish(uri); } }, Number(process.env.FAKE_LSP_DELAY ?? 20));
}

let buffer = Buffer.alloc(0);
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const head = buffer.indexOf('\r\n\r\n');
    if (head < 0) { return; }
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, head).toString())[1]);
    if (buffer.length < head + 4 + length) { return; }
    const message = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString('utf8'));
    buffer = buffer.subarray(head + 4 + length);
    log(message.method ?? 'answer');
    if (message.id === undefined) { notice(message.method, message.params); continue; }
    try { send({ id: message.id, result: answer(message.method, message.params) }); }
    catch (error) { send({ id: message.id, error: { code: -32601, message: error.message } }); }
  }
});
process.stdin.on('end', () => process.exit(0));
