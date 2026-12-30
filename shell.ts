/**
 * Shell text as simple commands. One pass from left to right with a stack of its own: the cost grows with the length
 * alone, and no nesting can exhaust the call stack.
 */

/** Where a later "cd" counts: a subshell or substitution has its own. */
export type Scope = { up?: Scope; dir?: string | undefined; known?: boolean };
type Redirect = { op: "<" | ">" | ">>"; path: string };
/** The commands from the first index up to, not including, the second. */
export type Range = readonly [from: number, to: number];
export type Command = {
  words: string[];
  redirects: Redirect[];
  /** Here-documents and here-strings. */
  input: string[];
  /** The commands of its own substitutions. */
  inner: Range;
  /** For the end of a group, the commands in it: what it writes. */
  body?: Range | undefined;
  /** The commands whose output it may read. */
  feed?: Range | undefined;
  scope: Scope;
  /** Set for what stands in (( ... )): "on" while it is arithmetic, not commands. */
  math?: { on: boolean } | undefined;
};
type Shell = {
  commands: Command[];
  /** False when a quote, substitution or group is still open at the end. */
  closed: boolean;
  /** Here-documents the shell looks for substitutions in. */
  documents: string[];
  comments: Range[];
};

/** In a word, VAR name END is a variable, and SUB the output of a substitution. */
export const VAR = "\u0001",
  END = "\u0002",
  SUB = "\u0003";
const MARKS = /[\u0001-\u0003]/g;
/** The text without characters that would read as one of these marks. */
export const unmarked = (text: string) => text.replace(MARKS, "");
/** A word as it was written, near enough to show and to match. */
export const spelled = (word: string) =>
  word.replace(/\u0001([^\u0002]*)\u0002/g, (_, name: string) => (name === "HOME" ? "~" : `$${name}`)).replaceAll(SUB, "$()");

/** Whether the shell fills in part of the word when it runs. */
export const computed = (word: string) => word.includes(VAR) || word.includes(SUB);
/** The word with a name in place of each part the shell fills in: "0", as streams and terminals are numbered. */
export const withNames = (word: string) => (computed(word) ? word.replace(/\u0001[^\u0002]*\u0002|\u0003/g, "0") : word);

/** Words that open a group with an end word of its own. */
const OPENERS: ReadonlySet<string> = new Set(["{", "if", "while", "until", "for", "select", "case"]);
const CLOSERS: ReadonlySet<string> = new Set(["}", "fi", "done", "esac"]);
/** Words a command may still follow. */
export const KEYWORDS: ReadonlySet<string> = new Set([
  "then",
  "else",
  "elif",
  "do",
  "!",
  "coproc",
  "{",
  "if",
  "while",
  "until",
  ...CLOSERS,
]);
const ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  r: "\r",
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  v: "\v",
};

// Sticky, so that each is tried at one place only.
const PLAIN = /[^\\'"`$\s;&|()<>#~]+/y;
const QUOTED = /[^\\"`$]+/y;
const NAME = /[A-Za-z_]\w*|[0-9@*#?$!-]/y;
/** The end of a plain ${name}, or of one item or all of an array. */
const BRACE_END = /(?:\[(?:[@*]|\$?\w+)\])?\}/y;
const DELIMITER = /-?[ \t]*((?:\\.|'[^'\n]*'|"[^"\n]*"|[^\s;&|()<>'"\\])+)/y;
const STREAM = /(?:\d+-?|-)(?![\w./])/y;
const ESCAPED = /x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|([0-7]{1,3})/y;
const tryAt = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** A command being read. */
type Draft = {
  words: string[];
  redirects: Redirect[];
  input: string[];
  /** Whether a here-document is to follow. */
  awaits: boolean;
  inner: number;
  body: Range | undefined;
  word: string | undefined;
  /** The last character of the word, and whether any of it was quoted. */
  last: string;
  quoted: boolean;
  /** What the word after a redirect is for. */
  redirect: Redirect["op"] | "<<<" | undefined;
  /** Whether the next word may still be a keyword or the program. */
  lead: boolean;
  /** Inside a=( ... ), whose words are no arguments. */
  array: boolean;
  /** Inside [[ ... ]], where < and > compare. */
  test: boolean;
  afterPipe: boolean;
};
/** Where the pipeline being read starts, what the next command reads, and what the group around it reads. */
type Pipe = { start: number; feed: Range | undefined; group: Range | undefined };
/** What is set aside while commands inside another command are read. */
type Outer = { draft: Draft; pipe: Pipe; scope: Scope; math: Command["math"]; cases: number };
type Frame =
  | { kind: '"' | "document" | "expansion" | "pattern" }
  | { kind: "group"; pipe: Pipe; from: number }
  | {
      kind: "$(" | "(" | "array" | "`" | "\\`";
      outer: Outer;
      /** Opened with two brackets, so arithmetic if it ends with two. */ double: boolean;
    };
type Holder = Extract<Frame, { outer: Outer }>;

class Reader {
  readonly commands: Command[] = [];
  readonly documents: string[] = [];
  readonly comments: Range[] = [];
  closed = true;
  readonly #text: string;
  #at = 0;
  #scope: Scope;
  #frames: Frame[] = [];
  #holders: Holder[] = [];
  #draft: Draft;
  #pipe: Pipe = { start: 0, feed: undefined, group: undefined };
  #math: Command["math"];
  /** How many "case" groups are open here: a ")" then ends a pattern. */
  #cases = 0;
  /** Here-documents named on this line, which start behind it. */
  #pending: { end: string; tabs: boolean; expands: boolean; into: string[] }[] = [];

  constructor(text: string, scope: Scope, document: boolean) {
    this.#text = text;
    this.#scope = scope;
    this.#draft = this.#fresh();
    if (document) this.#frames.push({ kind: "document" });
  }

  read(): Shell {
    const text = this.#text;
    for (; this.#at < text.length; this.#at++) {
      const kind = this.#frames.at(-1)?.kind;
      if (kind === '"' || kind === "document") this.#inQuotes(kind);
      else if (kind === "expansion" || kind === "pattern") this.#inExpansion(kind);
      else this.#inCommand();
    }
    if (this.#frames.some(({ kind }) => kind !== "group" && kind !== "document")) this.closed = false;
    while (this.#holders.length) this.#shut();
    for (const document of this.#pending) document.into.push("");
    this.#endCommand();
    return { commands: this.commands, closed: this.closed, documents: this.documents, comments: this.comments };
  }

  #fresh(): Draft {
    return {
      words: [],
      redirects: [],
      input: [],
      awaits: false,
      inner: this.commands.length,
      body: undefined,
      word: undefined,
      last: "",
      quoted: false,
      redirect: undefined,
      lead: true,
      array: false,
      test: false,
      afterPipe: false,
    };
  }
  #add(text: string) {
    const draft = this.#draft;
    draft.word = (draft.word ?? "") + text;
    if (text) draft.last = text[text.length - 1];
  }
  #endWord() {
    const draft = this.#draft,
      { word, redirect, quoted } = draft;
    if (word === undefined) return;
    draft.word = undefined;
    draft.last = "";
    draft.quoted = false;
    if (redirect) {
      draft.redirect = undefined;
      if (redirect === "<<<") draft.input.push(word);
      else draft.redirects.push({ op: redirect, path: word });
      return;
    }
    if (draft.array) return;
    if (draft.lead && !quoted) this.#keyword(word);
    if (word === "[[" && draft.lead) draft.test = true;
    else if (word === "]]") draft.test = false;
    draft.lead &&= !quoted && KEYWORDS.has(word);
    draft.words.push(word);
  }
  #keyword(word: string) {
    if (OPENERS.has(word)) {
      this.#frames.push({ kind: "group", pipe: this.#pipe, from: this.commands.length });
      // What a group reads, any command in it may read.
      this.#pipe = { ...this.#pipe, group: this.#pipe.feed };
      if (word === "case") this.#cases++;
    } else if (CLOSERS.has(word) && this.#frames.at(-1)?.kind === "group") {
      this.#draft.body = [this.#endGroup(), this.commands.length];
      if (word === "esac" && this.#cases) this.#cases--;
    }
  }
  /** Ends the innermost group and tells where its commands start. */
  #endGroup(): number {
    const { pipe, from } = this.#frames.pop() as Extract<Frame, { pipe: Pipe }>;
    this.#pipe = pipe;
    return from;
  }
  #endCommand() {
    this.#endWord();
    const { words, redirects, input, awaits, inner, body } = this.#draft;
    if (words.length || redirects.length || input.length || awaits)
      this.commands.push({
        words,
        redirects,
        input,
        inner: [inner, this.commands.length],
        body,
        feed: this.#pipe.feed,
        scope: this.#scope,
        math: this.#math,
      });
    this.#draft = this.#fresh();
  }
  #startPipeline(group = this.#pipe.group) {
    this.#pipe = { start: this.commands.length, feed: group, group };
  }
  /** The end of a pipeline: ; & && || or a new line. */
  #separate() {
    this.#endCommand();
    this.#startPipeline();
  }
  #pipeOn() {
    this.#endCommand();
    const { start, group } = this.#pipe;
    this.#pipe = { ...this.#pipe, feed: [group?.[0] ?? start, this.commands.length] };
    this.#draft.afterPipe = true;
  }

  /** Starts reading commands inside the word or command at hand. */
  #open(kind: Holder["kind"], double = false) {
    const frame: Holder = {
      kind,
      double,
      outer: { draft: this.#draft, pipe: this.#pipe, scope: this.#scope, math: this.#math, cases: this.#cases },
    };
    this.#frames.push(frame);
    this.#holders.push(frame);
    this.#startPipeline(kind === "(" ? this.#pipe.feed : undefined);
    this.#scope = { up: this.#scope };
    this.#draft = this.#fresh();
    this.#math = double ? { on: true } : kind === "(" && this.#math?.on ? this.#math : undefined;
    this.#cases = 0;
  }
  /** Ends the innermost of these, and whatever is left open in it. */
  #shut() {
    const frame = this.#holders.pop()!;
    for (let inner = this.#frames.pop()!; inner !== frame; inner = this.#frames.pop()!)
      if (inner.kind !== "group") this.closed = false;
    if (this.#draft.array) this.#endWord();
    else this.#endCommand();
    ({ draft: this.#draft, pipe: this.#pipe, scope: this.#scope, math: this.#math, cases: this.#cases } = frame.outer);
    if (frame.kind !== "(" && frame.kind !== "array") this.#add(SUB);
  }
  /** A backtick starts a substitution or ends the one it is in; escaped, one inside that. */
  #backtick(escaped: boolean) {
    const innermost = () => this.#holders.at(-1)?.kind;
    if (escaped) {
      if (innermost() === "\\`") this.#shut();
      else this.#open("\\`");
      return;
    }
    if (innermost() === "\\`") this.#shut();
    if (innermost() === "`") this.#shut();
    else this.#open("`");
  }
  /** What follows a "$" outside single quotes. */
  #dollar() {
    const text = this.#text,
      next = text[this.#at + 1];
    if (next === "(") {
      const double = text[this.#at + 2] === "(";
      this.#open("$(", double);
      this.#at += double ? 2 : 1;
      return;
    }
    const braced = next === "{",
      name = tryAt(NAME, text, this.#at + (braced ? 2 : 1))?.[0],
      end = braced ? tryAt(BRACE_END, text, this.#at + 2 + (name?.length ?? 0))?.[0] : "";
    if (!braced && !name) {
      this.#add("$");
      return;
    }
    if (end !== undefined) {
      this.#add(VAR + (name ?? "?") + END);
      this.#at += (name?.length ?? 0) + (braced ? 1 + end.length : 0);
      return;
    }
    // Any other expansion gives a value nobody can read here; the substitutions in it still run.
    this.#add(VAR + "?" + END);
    this.#frames.push({ kind: "expansion" });
    this.#at += 1 + (name?.length ?? 0);
  }

  #inQuotes(kind: '"' | "document") {
    const text = this.#text,
      char = text[this.#at],
      next = text[this.#at + 1] ?? "";
    if (char === '"' && kind === '"') this.#frames.pop();
    else if (char === "$") this.#dollar();
    else if (char === "`") this.#backtick(false);
    else if (char === "\\") {
      if (next === "`" && this.#holders.at(-1)?.kind.endsWith("`")) this.#backtick(true);
      else if (next !== "\n") this.#add(/[$"\\`]/.test(next) ? next : char + next);
      this.#at++;
    } else {
      const plain = tryAt(QUOTED, text, this.#at)?.[0] ?? char;
      this.#add(plain);
      this.#at += plain.length - 1;
    }
  }
  /** Inside \${...} or an extended pattern: only what runs commands counts. */
  #inExpansion(kind: "expansion" | "pattern") {
    const char = this.#text[this.#at];
    if (char === (kind === "pattern" ? ")" : "}")) this.#frames.pop();
    else if (char === "\\") this.#at++;
    else if (char === '"') this.#frames.push({ kind: '"' });
    else if (char === "'" && this.#frames.at(-2)?.kind !== '"') this.#singleQuoted();
    else if (char === "$") this.#dollar();
    else if (char === "`") this.#backtick(false);
  }
  /** Moves to the closing quote and returns what stands before it. */
  #singleQuoted(): string {
    const from = this.#at + 1,
      end = this.#text.indexOf("'", from);
    if (end < 0) this.closed = false;
    this.#at = end < 0 ? this.#text.length : end;
    return this.#text.slice(from, this.#at);
  }
  /** $'...', with its escapes read. */
  #ansiQuoted(): string {
    const text = this.#text,
      out: string[] = [];
    let at = this.#at + 2;
    for (; at < text.length && text[at] !== "'"; at++) {
      if (text[at] !== "\\") {
        out.push(text[at]);
        continue;
      }
      const code = tryAt(ESCAPED, text, ++at);
      if (code) {
        out.push(String.fromCharCode(code[3] ? parseInt(code[3], 8) & 255 : parseInt(code[1] ?? code[2], 16)));
        at += code[0].length - 1;
      } else out.push(ESCAPES[text[at]] ?? text[at] ?? "");
    }
    if (at >= text.length) this.closed = false;
    this.#at = at;
    return unmarked(out.join(""));
  }

  #inCommand() {
    const text = this.#text,
      at = this.#at,
      char = text[at],
      next = text[at + 1],
      draft = this.#draft;
    const plain = tryAt(PLAIN, text, at)?.[0];
    if (plain) {
      this.#add(plain);
      this.#at += plain.length - 1;
      return;
    }
    switch (char) {
      case "\\":
        if (next === "`" && this.#holders.at(-1)?.kind.endsWith("`")) this.#backtick(true);
        else if (next !== "\n") {
          this.#add(next ?? "");
          draft.quoted = true;
        }
        this.#at++;
        return;
      case "'":
        this.#add(this.#singleQuoted());
        draft.quoted = true;
        return;
      case '"':
        this.#add("");
        draft.quoted = true;
        this.#frames.push({ kind: '"' });
        return;
      case "`":
        this.#backtick(false);
        return;
      case "$":
        if (next === "'") {
          this.#add(this.#ansiQuoted());
          draft.quoted = true;
        } else if (next !== '"') this.#dollar();
        return;
      case "~": {
        const starts = draft.word === undefined || (draft.last === "=" && !draft.quoted);
        this.#add(starts && !/[\w+-]/.test(next ?? "") ? VAR + "HOME" + END : char);
        return;
      }
      case "#":
        if (draft.word === undefined) this.#comment();
        else this.#add(char);
        return;
      case "\n":
        this.#newLine();
        return;
      case ";":
        this.#separate();
        if (next === ";" || next === "&") this.#at++;
        return;
      case "&":
      case "|":
      case "(":
      case ")":
      case "<":
      case ">":
        if (draft.test) this.#endWord();
        else this.#operator(char, next);
        return;
      default:
        this.#endWord();
    }
  }
  #comment() {
    const end = this.#text.indexOf("\n", this.#at),
      to = end < 0 ? this.#text.length : end;
    this.comments.push([this.#at, to]);
    this.#at = to - 1;
  }
  #newLine() {
    const draft = this.#draft;
    // A list of an array goes on, and so does a line that ended with a pipe.
    if (draft.array) this.#endWord();
    else if (!(draft.afterPipe && draft.word === undefined && !draft.words.length)) this.#separate();
    if (this.#pending.length) this.#readDocuments();
  }
  /** Reads the here-documents that start behind this line, and moves to the end of the last. */
  #readDocuments() {
    const text = this.#text;
    let at = this.#at + 1;
    for (const { end, tabs, expands, into } of this.#pending.splice(0)) {
      const from = at;
      let to = text.length;
      while (at < text.length) {
        const found = text.indexOf("\n", at),
          eol = found < 0 ? text.length : found,
          start = at;
        at = eol + 1;
        const line = text.slice(start, eol);
        if ((tabs ? line.replace(/^\t+/, "") : line) === end) {
          to = start;
          break;
        }
      }
      const body = text.slice(from, to);
      into.push(body);
      if (expands && /\$\(|`/.test(body)) this.documents.push(body);
    }
    this.#at = at - 1;
  }

  #operator(char: string, next: string | undefined) {
    if (char === "&" && next === ">") {
      const appends = this.#text[this.#at + 2] === ">";
      this.#endWord();
      this.#draft.redirect = appends ? ">>" : ">";
      this.#at += appends ? 2 : 1;
    } else if (char === "|" && next !== "|") {
      this.#pipeOn();
      if (next === "&") this.#at++;
    } else if (char === "&" || char === "|") {
      this.#separate();
      if (next === char) this.#at++;
    } else if (char === "(") this.#openBracket(next);
    else if (char === ")") this.#closeBracket(next);
    else this.#redirect(char as "<" | ">", next);
  }
  #openBracket(next: string | undefined) {
    const draft = this.#draft;
    if (draft.word !== undefined && !draft.quoted && /[?*+@!]/.test(draft.last)) {
      this.#add("(");
      this.#frames.push({ kind: "pattern" });
      return;
    }
    if (draft.word !== undefined && !draft.quoted && draft.last === "=") {
      // More than one substitution gives.
      this.#add(SUB + VAR + "?" + END);
      this.#open("array");
      this.#draft.array = true;
      return;
    }
    if (next === ")" && draft.word !== undefined && draft.words.length === 0) {
      // name() names a function: it runs nothing yet.
      this.#draft = this.#fresh();
      this.#at++;
      return;
    }
    if (draft.word !== undefined || !draft.lead) this.#endCommand();
    this.#open("(", next === "(");
    if (next === "(") this.#at++;
  }
  #closeBracket(next: string | undefined) {
    if (this.#cases) {
      // The end of a pattern: what stands before it is no command.
      this.#endWord();
      this.#draft = this.#fresh();
      this.#startPipeline();
      return;
    }
    while (this.#frames.at(-1)?.kind === "group") this.#endGroup();
    const holder = this.#holders.at(-1);
    if (!holder || holder !== this.#frames.at(-1) || holder.kind.endsWith("`")) this.#separate();
    else if (holder.double && next !== ")") {
      // Two brackets, not arithmetic: all in them so far were commands.
      holder.double = false;
      if (this.#math) this.#math.on = false;
      this.#separate();
    } else {
      this.#shut();
      if (holder.double) this.#at++;
    }
  }
  #redirect(char: "<" | ">", next: string | undefined) {
    const text = this.#text;
    if (next === "(") {
      this.#open("$(");
      this.#at++;
      return;
    }
    if (this.#math?.on) {
      this.#add(char);
      return;
    }
    const draft = this.#draft;
    // The number or {name} of a stream stands right before it.
    if (draft.word !== undefined && !draft.quoted && /^(?:\d+|\{\w+\})$/.test(draft.word)) draft.word = undefined;
    else this.#endWord();
    if (text.startsWith("<<<", this.#at)) {
      draft.redirect = "<<<";
      this.#at += 2;
      return;
    }
    if (char === "<" && next === "<") {
      const found = tryAt(DELIMITER, text, this.#at + 2);
      draft.awaits = true;
      if (found)
        this.#pending.push({
          end: found[1].replace(/\\(.)|['"]/g, "$1"),
          tabs: found[0].startsWith("-"),
          expands: !/['"\\]/.test(found[1]),
          into: draft.input,
        });
      this.#at += 1 + (found?.[0].length ?? 0);
      return;
    }
    if (next === "&") {
      const stream = tryAt(STREAM, text, this.#at + 2);
      if (!stream) draft.redirect = char;
      this.#at += 1 + (stream?.[0].length ?? 0);
      return;
    }
    draft.redirect = next === ">" ? ">>" : char;
    if (next === ">" || (char === ">" && (next === "|" || next === "!"))) this.#at++;
  }
}

/** Reads all of the text, however it ends. A document is text in which only substitutions run. */
export const readShell = (text: string, scope: Scope = {}, document = false): Shell => new Reader(text, scope, document).read();
