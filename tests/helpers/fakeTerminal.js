'use strict';
// Loaded before the CLI (node -r): its pipes pass for a terminal, so the interactive chat runs in a test
// on every system. Messages from the test change the size: { columns, rows }.
const size = { columns: Number(process.env.TEST_COLUMNS) || 80, rows: Number(process.env.TEST_ROWS) || 24 };
for (const stream of [process.stdout, process.stderr]) {
  stream.isTTY = true;
  Object.assign(stream, size);
}
process.stdin.isTTY = true;
process.stdin.isRaw = false;
process.stdin.setRawMode = mode => { process.stdin.isRaw = mode; return process.stdin; };
process.on('message', next => {
  for (const stream of [process.stdout, process.stderr]) { Object.assign(stream, next); }
  process.stdout.emit('resize');
});
process.channel?.unref();
