// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * A reader for Erlang terms as `io:format("~p", ...)` prints them.
 *
 * A release's `rpc` verb prints the call's result this way (for example
 * `rpc "Beamtalk releaseInfo"` prints a map), so a journey parses that text into
 * plain data and validates it with a Zod schema. It reads the printed subset:
 * maps, lists, tuples, binaries, charlist strings, atoms, numbers and pids/refs/ports.
 *
 * Mapping: a binary or a charlist string -> string; an atom -> string, except
 * `true`/`false` -> boolean; a map -> object (keys rendered as strings); a list ->
 * array; a tuple -> `{ tuple: [...] }`; a pid/ref/port -> its printed text.
 */

export type ErlValue = string | number | boolean | ErlValue[] | { tuple: ErlValue[] } | { [k: string]: ErlValue };

export class ErlTermError extends Error {}

export function parseErlTerm(text: string): ErlValue {
  const p = new Reader(text);
  const v = p.value();
  p.ws();
  // A trailing `.` (as in a consult file) is allowed; anything else is not.
  if (p.peek() === '.') {
    p.i++;
    p.ws();
  }
  if (!p.eof()) p.fail('trailing text after the term');
  return v;
}

class Reader {
  i = 0;
  constructor(readonly s: string) {}

  eof(): boolean {
    return this.i >= this.s.length;
  }
  peek(n = 0): string {
    return this.s[this.i + n] ?? '';
  }
  fail(msg: string): never {
    const at = this.s.slice(Math.max(0, this.i - 20), this.i + 20);
    throw new ErlTermError(`${msg} at offset ${this.i}: ...${JSON.stringify(at)}...`);
  }
  ws(): void {
    while (!this.eof() && /\s/.test(this.peek())) this.i++;
  }
  expect(tok: string): void {
    this.ws();
    if (!this.s.startsWith(tok, this.i)) this.fail(`expected ${JSON.stringify(tok)}`);
    this.i += tok.length;
  }
  eat(tok: string): boolean {
    this.ws();
    if (this.s.startsWith(tok, this.i)) {
      this.i += tok.length;
      return true;
    }
    return false;
  }

  value(): ErlValue {
    this.ws();
    const c = this.peek();
    if (c === '#' && this.peek(1) === '{') return this.map();
    if (c === '[') return this.list();
    if (c === '{') return { tuple: this.seq('{', '}') };
    if (c === '<' && this.peek(1) === '<') return this.binary();
    if (c === '<') return this.angle();
    if (c === '#') return this.hashLiteral();
    if (c === '"') return this.quoted('"');
    if (c === "'") return this.quoted("'");
    if (c === '-' || c === '+' || /[0-9]/.test(c)) return this.number();
    if (/[a-z]/.test(c)) {
      const a = this.atom();
      return a === 'true' ? true : a === 'false' ? false : a;
    }
    return this.fail('unexpected character');
  }

  seq(open: string, close: string): ErlValue[] {
    this.expect(open);
    const out: ErlValue[] = [];
    if (this.eat(close)) return out;
    for (;;) {
      out.push(this.value());
      if (this.eat(close)) return out;
      this.expect(',');
    }
  }

  list(): ErlValue[] {
    this.expect('[');
    const out: ErlValue[] = [];
    if (this.eat(']')) return out;
    for (;;) {
      out.push(this.value());
      if (this.eat(']')) return out;
      if (this.eat('|')) this.fail('improper lists are not supported');
      this.expect(',');
    }
  }

  map(): { [k: string]: ErlValue } {
    this.expect('#{');
    const out: { [k: string]: ErlValue } = {};
    if (this.eat('}')) return out;
    for (;;) {
      const k = this.value();
      if (typeof k === 'object') this.fail('only scalar map keys are supported');
      this.expect('=>');
      const key = String(k);
      if (Object.prototype.hasOwnProperty.call(out, key)) this.fail(`duplicate map key ${JSON.stringify(key)}`);
      out[key] = this.value();
      if (this.eat('}')) return out;
      this.expect(',');
    }
  }

  binary(): string {
    this.expect('<<');
    this.ws();
    if (this.eat('>>')) return '';
    if (this.peek() === '"') {
      // ~p may split a long binary across lines: <<"abc"\n   "def">>.
      // A non-Latin-1 binary prints as <<"..."/utf8>>.
      let s = '';
      while (this.peek() === '"') {
        s += this.quoted('"');
        this.eat('/utf8');
        this.ws();
      }
      this.expect('>>');
      return s;
    }
    // <<1,2,3>>: bytes, decoded as UTF-8.
    const bytes: number[] = [];
    for (;;) {
      const n = this.number();
      if (!Number.isInteger(n) || n < 0 || n > 255) this.fail('expected a byte');
      bytes.push(n);
      if (this.eat('>>')) return Buffer.from(bytes).toString('utf8');
      this.expect(',');
    }
  }

  /** `<0.123.0>` (pid) printed as its text. */
  angle(): string {
    const m = /^<\d+\.\d+\.\d+>/.exec(this.s.slice(this.i));
    if (!m) this.fail('expected a pid');
    this.i += m[0].length;
    return m[0];
  }

  /** `#Ref<0.1.2.3>`, `#Port<0.5>`, `#Fun<m.0.1>` printed as their text. */
  hashLiteral(): string {
    const m = /^#[A-Z][A-Za-z]*<[^>]*>/.exec(this.s.slice(this.i));
    if (!m) this.fail('expected #Ref<...>, #Port<...> or #Fun<...>');
    this.i += m[0].length;
    return m[0];
  }

  quoted(q: '"' | "'"): string {
    this.expect(q);
    let out = '';
    for (;;) {
      if (this.eof()) this.fail('unterminated quoted text');
      const c = this.s[this.i++]!;
      if (c === q) return out;
      if (c !== '\\') {
        out += c;
        continue;
      }
      const e = this.s[this.i++] ?? '';
      const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', s: ' ', e: '\x1b', b: '\b', f: '\f', v: '\v', d: '\x7f' };
      if (e in simple) out += simple[e];
      else if (e === 'x' && this.peek() === '{') {
        const end = this.s.indexOf('}', this.i);
        if (end < 0) this.fail('unterminated \\x{...}');
        out += String.fromCodePoint(Number.parseInt(this.s.slice(this.i + 1, end), 16));
        this.i = end + 1;
      } else if (/[0-7]/.test(e)) {
        let oct = e;
        while (oct.length < 3 && /[0-7]/.test(this.peek())) oct += this.s[this.i++];
        out += String.fromCharCode(Number.parseInt(oct, 8));
      } else out += e; // \" \' \\ and anything else: the character itself
    }
  }

  atom(): string {
    const m = /^[a-z][A-Za-z0-9_@]*/.exec(this.s.slice(this.i));
    if (!m) this.fail('expected an atom');
    this.i += m[0].length;
    return m[0];
  }

  number(): number {
    this.ws();
    const m = /^[-+]?(\d+#[0-9A-Za-z]+|\d+\.\d+(?:[eE][-+]?\d+)?|\d+)/.exec(this.s.slice(this.i));
    if (!m) this.fail('expected a number');
    this.i += m[0].length;
    const t = m[0];
    if (t.includes('#')) {
      const [base, digits] = t.replace(/^[-+]/, '').split('#') as [string, string];
      const v = Number.parseInt(digits, Number(base));
      return t.startsWith('-') ? -v : v;
    }
    return Number(t);
  }
}
