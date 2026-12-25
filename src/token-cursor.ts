import type { Token, TokenKind } from "./lexer.ts";

/** Where reading is in a fragment's tokens, and what it sees next: past the line breaks, where it ignores them. */
export class TokenCursor {
  /** The raw index of the next token, line breaks counted. */
  position = 0;
  /** Above zero inside `( )` and an interpolation, where a line break is passed over. */
  newlinesIgnored = 0;
  private readonly closerAt: Int32Array;
  private readonly openerAt: Int32Array;

  constructor(private readonly tokens: readonly Token[]) {
    ({ closerAt: this.closerAt, openerAt: this.openerAt } = matchBrackets(tokens));
  }

  /** The token at raw `index`, the end past the last. */
  tokenAt(index: number): Token {
    const { tokens } = this;
    return tokens[index < tokens.length ? index : tokens.length - 1]!;
  }

  kindAt(index: number): TokenKind {
    return this.tokenAt(index).kind;
  }

  /** The token at the cursor, a line break included. */
  get current(): Token {
    return this.tokenAt(this.position);
  }

  /** The raw index of the token at `offset`, or of the first after it. */
  indexAt(offset: number): number {
    let low = 0;
    let high = this.tokens.length - 1;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.tokens[middle]!.end <= offset) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  /** The token before raw `index`, a line break included; none at the start. */
  tokenBefore(index = this.position): Token | undefined {
    return index > 0 ? this.tokenAt(index - 1) : undefined;
  }

  /** The raw index of the bracket that pairs with the one at raw `index`; -1 where none does. */
  partnerOf(index: number): number {
    const closer = this.closerAt[index] ?? -1;
    return closer >= 0 ? closer : (this.openerAt[index] ?? -1);
  }

  /** Whether the token at raw `index` closes a bracket. */
  closesAt(index: number): boolean {
    return (this.openerAt[index] ?? -1) >= 0;
  }

  /** The next token, stepped over, where it is `kind`; none otherwise. */
  accept(kind: TokenKind): Token | undefined {
    return this.at(kind) ? this.next() : undefined;
  }

  peek(offset = 0): Token {
    if (offset === 0 && this.newlinesIgnored === 0) return this.tokenAt(this.position);
    let index = this.position;
    for (;;) {
      let token = this.tokenAt(index);
      while (this.newlinesIgnored > 0 && token.kind === "newline") token = this.tokenAt(++index);
      if (offset === 0) return token;
      offset--;
      index++;
    }
  }

  at(kind: TokenKind): boolean {
    return this.peek().kind === kind;
  }

  atName(text: string): boolean {
    return this.at("name") && this.peek().text === text;
  }

  /** The index of the first token at or after `index` that reading sees, past the line breaks it skips. */
  visibleIndex(index: number): number {
    while (this.newlinesIgnored > 0 && this.tokens[index]?.kind === "newline") index++;
    return Math.min(index, this.tokens.length - 1);
  }

  /** The index of the next token reading sees. */
  get nextIndex(): number {
    return this.visibleIndex(this.position);
  }

  next(): Token {
    while (this.newlinesIgnored > 0 && this.tokens[this.position]!.kind === "newline") this.position++;
    const token = this.tokens[this.position]!;
    if (token.kind !== "eof") this.position++;
    return token;
  }

  ignoringNewlines<T>(read: () => T): T {
    this.newlinesIgnored++;
    try {
      return read();
    } finally {
      this.newlinesIgnored--;
    }
  }

  heedingNewlines<T>(read: () => T): T {
    const outer = this.newlinesIgnored;
    this.newlinesIgnored = 0;
    try {
      return read();
    } finally {
      this.newlinesIgnored = outer;
    }
  }
}

/** Each bracket's partner, -1 where it has none: a closer pairs with the nearest open bracket of its kind, which closes the brackets opened inside it. */
export function matchBrackets(tokens: readonly Token[]): { closerAt: Int32Array; openerAt: Int32Array } {
  const closerAt = new Int32Array(tokens.length).fill(-1);
  const openerAt = new Int32Array(tokens.length).fill(-1);
  const open: number[] = [];
  const openOfKind = new Map<TokenKind, number>();
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.kind === "(" || token.kind === "[" || token.kind === "{") {
      open.push(index);
      openOfKind.set(token.kind, (openOfKind.get(token.kind) ?? 0) + 1);
      continue;
    }
    const opener = OPENER[token.kind];
    if (!opener || !openOfKind.get(opener)) continue;
    for (;;) {
      const inner = open.pop()!;
      const kind = tokens[inner]!.kind;
      openOfKind.set(kind, openOfKind.get(kind)! - 1);
      if (kind !== opener) continue;
      closerAt[inner] = index;
      openerAt[index] = inner;
      break;
    }
  }
  return { closerAt, openerAt };
}

/** Each closing bracket's opener. */
const OPENER: Readonly<Partial<Record<TokenKind, TokenKind>>> = Object.freeze({ ")": "(", "]": "[", "}": "{" });

/** Whether `kind` closes a bracket. */
export const isCloser = (kind: TokenKind): boolean => OPENER[kind] !== undefined;
