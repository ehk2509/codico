// v8 copy of streamResumeOverlapIntegrated.v7.verifier.js. What is required is unchanged: an exported overlap
// calculation in streamCompletion, applied at the agent's resume path in agentProvider.ts, directly or through
// functions of streamCompletion that call it.
//
// One correction. v7 found functions with a pattern that expected the parameter list right after the name, so
// a helper with type parameters (`export async function* trimContinuationSeam<C extends { type: string }>(`)
// was not seen, and a correct solution that applied the calculation at the resume path through it was rejected.
// v8 reads both files with the TypeScript parser the project already installs (no type checking), so it sees
// every named function however it is declared: declarations, generators, methods, and constants holding an arrow
// function or a function expression.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function transformFromCandidate(fn, previous, continuation) {
  let result;
  try {
    result = fn(previous, continuation);
  } catch {
    return null;
  }

  if (Number.isInteger(result) && result >= 0 && result <= continuation.length) {
    return continuation.slice(result);
  }
  if (typeof result === 'string') {
    return result;
  }
  return null;
}

function findOverlapCandidate() {
  const mod = require('../out/streamCompletion.js');
  const cases = [
    {
      previous: 'API service is ready.\n\nNow creating the component files, starting with the price',
      continuation: 'Now creating the component files, starting with the price ticker and chart.',
      expected: ' ticker and chart.',
    },
    {
      previous: 'API service is ready.\n\nNow creating the component files, starting with the price',
      continuation: ' ticker and chart components.',
      expected: ' ticker and chart components.',
    },
    {
      previous: 'API service is ready.\nNow creating the component',
      continuation: '\nNow creating the component',
      expected: '',
    },
    {
      previous: '',
      continuation: 'anything',
      expected: 'anything',
    },
    {
      previous: 'alpha beta gamma',
      continuation: 'unrelated continuation',
      expected: 'unrelated continuation',
    },
  ];

  for (const [name, value] of Object.entries(mod)) {
    if (typeof value !== 'function') { continue; }
    if (/^class\s/.test(Function.prototype.toString.call(value))) { continue; }

    const outputs = cases.map(({ previous, continuation }) =>
      transformFromCandidate(value, previous, continuation)
    );
    if (outputs.every((output, index) => output === cases[index].expected)) {
      return { name, fn: value };
    }
  }

  return null;
}

function parse(file, source) {
  const ts = require('typescript');
  return { ts, sourceFile: ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS) };
}

/** The name a call is made by: foo(…), this.foo(…), x.foo(…) → "foo". */
function calleeName(ts, call) {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) { return callee.text; }
  if (ts.isPropertyAccessExpression(callee)) { return callee.name.text; }
  return null;
}

/** Each named function of a module (however it is declared) → the names it calls. */
function functionCalls(file, source) {
  const { ts, sourceFile } = parse(file, source);
  const calls = new Map();
  const nameOf = node => {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) { return node.name.text; }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) { return node.name.text; }
    return null;
  };
  const collect = (node, into) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(ts, node);
      if (name) { into.add(name); }
    }
    ts.forEachChild(node, child => collect(child, into));
  };
  const visit = node => {
    const name = nameOf(node);
    if (name) {
      const into = calls.get(name) || new Set();
      collect(node, into);
      calls.set(name, into);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return calls;
}

function integratedRecoveryCall(providerSource, streamSource, candidateName) {
  // The calculation, and every function of streamCompletion that calls it, directly or through another
  const accepted = new Set([candidateName]);
  const calls = functionCalls('streamCompletion.ts', streamSource);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, called] of calls) {
      if (!accepted.has(name) && [...called].some(callee => accepted.has(callee))) {
        accepted.add(name);
        changed = true;
      }
    }
  }

  // One of them called by agentProvider where it resumes a stream
  const { ts, sourceFile } = parse('agentProvider.ts', providerSource);
  let found = null;
  const visit = node => {
    if (found) { return; }
    if (ts.isCallExpression(node)) {
      const name = calleeName(ts, node);
      if (name && accepted.has(name)) {
        const at = node.getStart(sourceFile);
        const nearby = providerSource.slice(Math.max(0, at - 1200), at + 1600);
        if (/resume|recover|cutoff|partial|continuation|buffer|overlap/i.test(nearby)) {
          found = name;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

test('resume overlap calculation is applied at the recovery seam', () => {
  const candidate = findOverlapCandidate();
  assert.ok(candidate, 'expected a reusable exported overlap calculation in streamCompletion');

  const providerSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'agentProvider.ts'),
    'utf8',
  );
  const streamSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'streamCompletion.ts'),
    'utf8',
  );

  const integratedName = integratedRecoveryCall(providerSource, streamSource, candidate.name);
  assert.ok(
    integratedName,
    'the overlap calculation must be used directly or through an exported streamCompletion recovery helper called by the agent resume path',
  );
});
