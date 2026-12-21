'use strict';
// What a terminal shows after some output: enough of one for the CLI's own drawing (text, colours ignored,
// placing the cursor, erasing, a scroll region, the alternate screen).

/** Columns of a character, as terminals count the ones the CLI prints. */
const widthOf = char => {
  const code = char.codePointAt(0);
  if ((code >= 0x300 && code <= 0x36f) || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) { return 0; }
  return (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xff00 && code <= 0xff60) || (code >= 0x1f300 && code <= 0x1faff) ? 2 : 1;
};

class Screen {
  constructor(columns, rows) {
    Object.assign(this, { columns, rows });
    this.main = this.blank();
    this.alternate = false;
    /** Rows that scrolled off the top of the terminal's own screen. */
    this.history = [];
    Object.assign(this, { x: 0, y: 0, top: 0, bottom: rows - 1, saved: { x: 0, y: 0 }, rest: '' });
    this.cells = this.main;
  }

  blank() { return Array.from({ length: this.rows }, () => []); }

  resize(columns, rows) {
    // Real terminals wrap anew; the CLI draws everything again, so only the size matters here.
    Object.assign(this, { columns, rows, top: 0, bottom: rows - 1 });
    for (const cells of new Set([this.main, this.cells])) { while (cells.length < rows) { cells.push([]); } cells.length = rows; }
    this.y = Math.min(this.y, rows - 1);
    this.x = Math.min(this.x, columns - 1);
  }

  lineFeed() {
    if (this.y === this.bottom) {
      const [gone] = this.cells.splice(this.top, 1);
      this.cells.splice(this.bottom, 0, []);
      if (!this.alternate && this.top === 0) { this.history.push(gone); }
    } else if (this.y < this.rows - 1) { this.y++; }
  }

  put(char) {
    const width = widthOf(char);
    if (!width) { return; }
    if (this.x + width > this.columns) { this.x = 0; this.lineFeed(); }
    const row = this.cells[this.y];
    while (row.length < this.x) { row.push(' '); }
    row[this.x] = char;
    if (width === 2) { row[this.x + 1] = ''; }
    this.x += width;
  }

  csi(mark, params, final) {
    const n = params.split(';').map(Number);
    const one = Math.max(1, n[0] || 1);
    const row = this.cells[this.y];
    if (mark === '?') {
      if (n[0] === 1049) {
        if (final === 'h' && !this.alternate) { this.kept = { x: this.x, y: this.y }; this.cells = this.blank(); this.alternate = true; }
        else if (final === 'l' && this.alternate) { this.cells = this.main; Object.assign(this, this.kept, { alternate: false }); }
      }
      return;
    }
    switch (final) {
      case 'H': this.y = Math.min(this.rows, n[0] || 1) - 1; this.x = Math.min(this.columns, n[1] || 1) - 1; break;
      case 'A': this.y = Math.max(0, this.y - one); break;
      case 'B': this.y = Math.min(this.rows - 1, this.y + one); break;
      case 'C': this.x = Math.min(this.columns - 1, this.x + one); break;
      case 'D': this.x = Math.max(0, this.x - one); break;
      case 'G': this.x = Math.min(this.columns, one) - 1; break;
      case 'K': if (n[0] === 2) { row.length = 0; } else if (!n[0]) { row.length = Math.min(row.length, this.x); } break;
      case 'J':
        if (n[0] === 2) { this.cells.forEach(cells => { cells.length = 0; }); }
        else if (n[0] === 3) { this.history = []; }
        else if (!n[0]) { row.length = Math.min(row.length, this.x); this.cells.slice(this.y + 1).forEach(cells => { cells.length = 0; }); }
        break;
      case 'r': this.top = (n[0] || 1) - 1; this.bottom = (n[1] || this.rows) - 1; this.x = this.y = 0; break;
      default: break;   // colours, and what this terminal does not have
    }
  }

  write(text) {
    this.rest += text;
    // eslint-disable-next-line no-control-regex
    const piece = /\x1b\[([?<>=]?)([\d;:]*)[ -/]*([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b([78=>])|[^\x1b]/guy;
    let at = 0;
    for (let match = piece.exec(this.rest); match; match = piece.exec(this.rest)) {
      at = piece.lastIndex;
      const [all, mark, params, final, short] = match;
      if (final) { this.csi(mark, params, final); }
      else if (short === '7') { this.saved = { x: this.x, y: this.y }; }
      else if (short === '8') { Object.assign(this, this.saved); }
      else if (all[0] === '\x1b') { continue; }
      else if (all === '\n') { this.lineFeed(); if (this.newLine !== false) { this.x = 0; } }
      else if (all === '\r') { this.x = 0; }
      else if (all === '\b') { this.x = Math.max(0, this.x - 1); }
      else if (all === '\t') { this.x = Math.min(this.columns - 1, (Math.floor(this.x / 8) + 1) * 8); }
      else if (all >= ' ') { this.put(all); }
    }
    this.rest = this.rest.slice(at);
    return this;
  }

  /** The rows as text, without the spaces at their ends. */
  text() { return this.cells.map(row => Array.from(row, char => char ?? ' ').join('').trimEnd()); }
  /** What was printed on the terminal's own screen, also what scrolled away. */
  scrollback() { return [...this.history, ...this.main].map(row => Array.from(row, char => char ?? ' ').join('').trimEnd()); }
}

module.exports = { Screen };
