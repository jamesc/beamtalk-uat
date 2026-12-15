// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * A reader for Beamtalk print strings, as a release's `rpc` verb prints a Beamtalk value
 * since BT-5377 (beamtalk #5959): the text the REPL shows, e.g. `"hello"`, `#active`,
 * `#(1, 2)`, `Actor(Counter, 0.123.0)`, `Counter`. A plain Erlang map or tuple with no
 * Beamtalk value inside (such as `Beamtalk releaseInfo`'s map) still prints as an Erlang
 * term (`~tp`), which {@link parseErlTerm} reads; {@link parseRpcResult} tries both.
 *
 * It reads the printed subset strictly, so that Erlang term text is never misread as a print
 * string:
 *  - a String: `"..."` with the ADR 0138 escapes only (`""` is a quote, `\\`, `\{`, `\r`,
 *    `\n`, `\t`, `\0`); a raw `{`, or any other backslash escape, is not a print string;
 *  - a Symbol: `#name` (the name verbatim, up to a delimiter), or `#'...'` when the name is not
 *    a lexer-readable spelling (a node name `#'name@host'`, `#'foo bar'`; BT-6247): the text
 *    between the quotes, a doubled `''` being one `'`, and a delimiter inside it ordinary text. A
 *    quote that is never closed is refused. The bare operator Symbols that contain a comma
 *    (`#,`) are not read: `,` separates collection elements;
 *  - a List or Array: `#(a, b)`, `#[a, b]`; a tuple: `{a, b}`; a Dictionary: `#{k => v}`;
 *  - an Integer or a Float; `true`, `false`, `nil`;
 *  - a class or a kind-headed label: `Counter`, `Integer class`, `Block/2`,
 *    `Actor(Counter, 0.123.0)`, `Set(1, 2)`, as its text.
 * A lowercase bare word other than `true`/`false`/`nil` (an Erlang atom) is refused.
 *
 * Mapping, the same as {@link parseErlTerm}'s so a caller sees one shape whichever format the
 * node printed: a String or a Symbol -> string; `true`/`false` -> boolean; `nil` -> `'nil'`
 * (as the atom reads); a List or Array -> array; a tuple -> `{ tuple: [...] }`; a Dictionary
 * -> object (keys rendered as strings); a label -> its text.
 */

import { ErlTermError, parseErlTerm, type ErlValue } from './erlterm.ts';

export class PrintStringError extends Error {}

export function parsePrintString(text: string): ErlValue {
  const p = new Reader(text);
  const v = p.value();
  p.ws();
  if (!p.eof()) p.fail('trailing text after the value');
  return v;
}

/**
 * What a release's `rpc` printed, as data: a Beamtalk print string (BT-5377), else an Erlang
 * term (a plain Erlang result, or a node running a launcher from before BT-5377). Throws when
 * the text is neither, naming both reasons.
 */
export function parseRpcResult(text: string): ErlValue {
  const t = text.trim();
  try {
    return parsePrintString(t);
  } catch (e) {
    if (!(e instanceof PrintStringError)) throw e;
    try {
      return parseErlTerm(t);
    } catch (e2) {
      if (!(e2 instanceof ErlTermError)) throw e2;
      throw new PrintStringError(`rpc printed neither a Beamtalk print string (${e.message}) nor an Erlang term (${e2.message})`);
    }
  }
}

/** Characters that end a Symbol or a number: whitespace and the collection punctuation. */
const DELIM = /[\s,()[\]{}]/;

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
    throw new PrintStringError(`${msg} at offset ${this.i}: ...${JSON.stringify(at)}...`);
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
    if (c === '"') return this.string();
    if (c === '#') {
      const n = this.peek(1);
      if (n === '(') return this.seq('#(', ')');
      if (n === '[') return this.seq('#[', ']');
      if (n === '{') return this.dict();
      return this.symbol();
    }
    if (c === '{') return { tuple: this.seq('{', '}') };
    if (c === '-' || /[0-9]/.test(c)) return this.number();
    if (/[A-Z]/.test(c)) return this.label();
    if (/[a-z]/.test(c)) {
      const m = /^[a-z][A-Za-z0-9_]*/.exec(this.s.slice(this.i))!;
      if (m[0] === 'true' || m[0] === 'false' || m[0] === 'nil') {
        this.i += m[0].length;
        return m[0] === 'true' ? true : m[0] === 'false' ? false : 'nil';
      }
      return this.fail('a lowercase bare word is an Erlang atom, not a print string');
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

  dict(): { [k: string]: ErlValue } {
    this.expect('#{');
    const out: { [k: string]: ErlValue } = {};
    if (this.eat('}')) return out;
    for (;;) {
      const k = this.value();
      if (typeof k === 'object') this.fail('only scalar Dictionary keys are supported');
      this.expect('=>');
      const key = String(k);
      if (Object.prototype.hasOwnProperty.call(out, key)) this.fail(`duplicate Dictionary key ${JSON.stringify(key)}`);
      out[key] = this.value();
      if (this.eat('}')) return out;
      this.expect(',');
    }
  }

  /** `"..."` with the ADR 0138 escapes, and nothing else. */
  string(): string {
    this.expect('"');
    let out = '';
    for (;;) {
      if (this.eof()) this.fail('unterminated String');
      const c = this.s[this.i++]!;
      if (c === '"') {
        if (this.peek() === '"') {
          this.i++;
          out += '"';
          continue;
        }
        return out;
      }
      if (c === '{') this.fail('a raw { is never in a String print string (it prints as \\{)');
      if (c !== '\\') {
        out += c;
        continue;
      }
      const e = this.s[this.i++] ?? '';
      const esc: Record<string, string> = { '\\': '\\', '{': '{', r: '\r', n: '\n', t: '\t', '0': '\0' };
      if (!(e in esc)) this.fail(`\\${e} is not a print-string escape`);
      out += esc[e];
    }
  }

  /** `#name` (verbatim up to a delimiter) or `#'quoted name'` (`''` is one `'`). */
  symbol(): string {
    this.expect('#');
    if (this.peek() === "'") {
      this.i++;
      let out = '';
      for (;;) {
        if (this.eof()) this.fail('unterminated quoted Symbol');
        const c = this.s[this.i++]!;
        if (c !== "'") {
          out += c;
        } else if (this.peek() === "'") {
          this.i++;
          out += "'";
        } else {
          if (!this.eof() && !DELIM.test(this.peek())) this.fail('a quoted Symbol runs into other text');
          return out;
        }
      }
    }
    const start = this.i;
    while (!this.eof() && !DELIM.test(this.peek()) && this.peek() !== '"') this.i++;
    if (this.i === start) this.fail('expected a Symbol name after #');
    return this.s.slice(start, this.i);
  }

  number(): number {
    const m = /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/.exec(this.s.slice(this.i));
    if (!m) this.fail('expected a number');
    this.i += m[0].length;
    if (!this.eof() && !DELIM.test(this.peek())) this.fail('a number runs into other text');
    return Number(m[0]);
  }

  /**
   * A class name or a kind-headed label, as its text: `Counter`, `Integer class`, `Block/2`,
   * `Actor(Counter, 0.123.0)` (the parentheses balanced).
   */
  label(): string {
    const start = this.i;
    const m = /^[A-Z][A-Za-z0-9_]*(?: class\b|\/\d+)?/.exec(this.s.slice(this.i))!;
    this.i += m[0].length;
    if (this.peek() === '(') {
      let depth = 0;
      for (;;) {
        if (this.eof()) this.fail('unbalanced ( in a label');
        const c = this.s[this.i++]!;
        if (c === '(') depth++;
        else if (c === ')' && --depth === 0) break;
      }
    }
    return this.s.slice(start, this.i);
  }
}
