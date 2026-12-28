/** Shell text as simple commands: the lexer, and the helpers that read a command's words, wrappers and redirections. */
/** One simple command: its words with quotes removed, the heredoc bodies it reads, whether `|` feeds it, and whether it runs inside a substitution, whose output another command reads. */
/** `piped`: it may read a pipe, its group's too. `joined`: a `|` stands right before it, whatever group it is in. */
export type Command = { words: string[]; heredocs: string[]; piped: boolean; joined: boolean; substituted?: true };

/**
 * Programs that run the command in their later words, as `xargs kill` or `timeout 5 rm -rf x`, with their options:
 * `flags` and `long` take no value, `valued` and `longValued` take the rest of the word or the next one, `glued` take
 * only the rest of the word (`xargs -eEOF`, `-i{}`), `longOptional` take a value only after `=`, `writes` name the
 * options whose value is a file the wrapper writes (`time -o`), `positional`
 * words (a duration, a lock file, a CPU mask) come before the command, and `script` names the valued options whose value
 * is a shell command. The command is then found exactly; an option not listed makes every tail count as the command.
 */
type WrapperSpec = { flags?: string; valued?: string; glued?: string; long?: readonly string[]; longValued?: readonly string[]; longOptional?: readonly string[]; positional?: number; script?: readonly string[]; writes?: readonly string[] };
const WRAPPER_SPECS: Readonly<Record<string, WrapperSpec>> = {
  env: {
    flags: "i0v",
    valued: "auCSPL",
    long: ["--ignore-environment", "--null", "--debug", "--list-signal-handling"],
    longValued: ["--argv0", "--unset", "--chdir", "--split-string"],
    longOptional: ["--block-signal", "--default-signal", "--ignore-signal"]
  },
  nice: { valued: "n", longValued: ["--adjustment"] },
  nohup: {},
  timeout: { flags: "fpv", valued: "sk", long: ["--foreground", "--preserve-status", "--verbose"], longValued: ["--signal", "--kill-after"], positional: 1 },
  exec: { flags: "cl", valued: "a" },
  command: { flags: "pvV" },
  builtin: {},
  time: { flags: "plaqvh", valued: "fo", long: ["--portability", "--append", "--verbose", "--quiet"], longValued: ["--format", "--output"], writes: ["o", "--output"] },
  stdbuf: { valued: "ioe", longValued: ["--input", "--output", "--error"] },
  ionice: { flags: "t", valued: "cnpPu", long: ["--ignore"], longValued: ["--class", "--classdata", "--pid", "--pgid", "--uid"] },
  caffeinate: { flags: "dimsu", valued: "tw" },
  setsid: { flags: "cfw", long: ["--ctty", "--fork", "--wait"] },
  flock: {
    flags: "sxeunoF",
    valued: "Ewc",
    long: ["--shared", "--exclusive", "--unlock", "--nonblock", "--nb", "--close", "--no-fork", "--fcntl", "--verbose"],
    longValued: ["--timeout", "--wait", "--conflict-exit-code", "--command"],
    positional: 1,
    script: ["c", "--command"]
  },
  unbuffer: { flags: "p" },
  taskset: { flags: "apc", long: ["--all-tasks", "--pid", "--cpu-list"], positional: 1 },
  chrt: {
    flags: "abdefimoprRv",
    valued: "TPD",
    long: [
      "--all-tasks",
      "--batch",
      "--deadline",
      "--ext",
      "--fifo",
      "--idle",
      "--max",
      "--other",
      "--pid",
      "--rr",
      "--reset-on-fork",
      "--verbose"
    ],
    longValued: ["--sched-runtime", "--sched-period", "--sched-deadline"],
    positional: 1
  },
  busybox: {},
  toybox: {},
  xargs: {
    flags: "0rtpxo",
    valued: "ILnPsEdaRSJ",
    glued: "eil",
    long: ["--null", "--no-run-if-empty", "--verbose", "--interactive", "--exit", "--open-tty", "--show-limits"],
    longOptional: ["--replace", "--eof"],
    longValued: ["--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--max-lines", "--process-slot-var"]
  },
};
export const WRAPPERS: ReadonlySet<string> = new Set(Object.keys(WRAPPER_SPECS));
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "coproc"]);
/** The words that open a compound command, each with the one that closes it, and those that may follow a complete one with no `;` (`if ((1)) then`, `fi done`). */
const OPENERS = new Map([["{", "}"], ["if", "fi"], ["while", "done"], ["until", "done"], ["for", "done"], ["select", "done"], ["case", "esac"]]), CLOSERS = new Set(OPENERS.values());
const FOLLOWERS = new Set([...CLOSERS, "then", "else", "elif", "do", "{"]);
// `+=` appends, and is an assignment prefix as `=` is.
export const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
export const REDIRECT = /^(?:\d*|&)[<>]/;
/** Marks a word holding a substitution's output, which nobody can read before it runs. */
export const SUBSTITUTED = "$()";
/** Marks a word that only looks like a redirect because of quoting (`'>~/.bashrc'`), so it stays data. */
export const LITERAL = "\u0001";
/** An output redirect word, alone (`>`) or holding its target (`2>/dev/sda`): `>`, `>>`, `>|`, `&>`, `>&`, `<>`. */
export const OUTPUT = /^(?:\d*|&)(?:>>?(?:&[|!]?|[|!])?|<>)(.*)$/;

/**
 * An array index that is surely one word here as in bash: plain text, $name, a simple ${...}, $(...) or $((...)), quoted text
 * and `b[1]`. In any other, bash may read a blank, an operator, a comment sign or a line break as part of the index, where
 * this splits the text. It only adds a reason: how the text is split does not depend on it.
 */
const INDEX = /\[(?:[^\s'"`$\\;|&<>()#[\]]|(?<=\w)#(?=\w)|(?<=\w)\[[\w$@*+-]*\](?!\+?=)|\[:\w+:\]|\$(?:\w|[@*#?!$-]|\{[#!]?\w+(?:\[[\w$@*]+\])?\}|\(\([\w $+*\/%-]*\)\)|\((?!\()[^()'"`\\#<\n]*\))|'[^'[\]\n]*'|"(?:[^"`$\\[\]\n]|\$(?:\w|\{[#!]?\w+\}|\((?!\()[^()'"`\\#<\n]*\)))*")*\]/y;
/** Whether an assignment may stand after `words`, as before the program: also behind `time`, and after any keyword, which may be an argument (`cat do`). */
function assignable(words: readonly string[]): boolean {
  let rest = words.slice(start(words));
  while (rest[0] === "time") {
    rest = rest.slice(1);
    while (rest[0]?.startsWith("-")) rest = rest.slice(1);
    rest = rest.slice(start(rest));
  }
  return !rest.length || KEYWORDS.has(rest.at(-1)!);
}

/** What an escape of one letter in $'...' stands for; any other character stands for itself. */
const ANSI: Readonly<Record<string, string>> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

type Lexed = { commands: Command[]; end: number; closed: boolean; complex: boolean; defines: boolean; unread: boolean };
/**
 * Splits shell text into simple commands, at `; & | ( )`, newlines, `$(...)`, `<(...)` and backticks. Quotes and heredoc
 * bodies become words or bodies of their command, never commands; substitutions inside double quotes and unquoted
 * heredocs still run, so they are commands of their own, and the word holding one reads `$()`. `closed` is false when
 * a quote, substitution or heredoc never ends, `defines` true when it may define a function: a `(` follows a word.
 * `failed` holds where in `s` no arithmetic starts, so that nested tries are made once and not twice a level;
 * `parens` what each $( in `s` holds, since one in a failed try is read again.
 * `unread` is true when an array index before a program, or in `name=(...)`, has no certain end: what runs is then not known.
 */
export function lex(s: string, from: number, until?: ")", spans?: [number, number][], failed = new Set<number>(), parens = new Map<number, Lexed>()): Lexed {
  const commands: Command[] = [], nested: Command[] = [];
  const pending: { delimiter: string; strip: boolean; expand: boolean; into: string[] }[] = [];
  let words: string[] = [], heredocs: string[] = [], word: string | undefined, piped = false, pipeBefore = false, closed = true, depth = 0, complex = false, defines = false, unread = false;
  // Whether the word so far began quoted or escaped: a quoted `>` is data, so its word is marked LITERAL, and an unquoted
  // `<` or `>` after it starts a redirect of its own (`''>x`, `"2">x`).
  let literal = false;
  // The open groups and compound commands, each with the word that closes it and whether it is a pipe's reader: every command
  // in such a one may read that pipe, `( true; sh )` and `{ true; sh; }`. `head` is true until its `do` or `then`, `loop` for a `for` or `select`.
  const groups: { end: string; reads: boolean; head: boolean; loop: boolean }[] = [];
  // Depths at which a `case` is open: a `)` at that depth ends a pattern, it closes no substitution or subshell.
  // `head` is where its `case` word stands until its `in` is read; `from` is where the words of the pattern being read start.
  const cases: { depth: number; head: number; from?: number }[] = [];
  // Whether the word so far has any quoting, and whether every word before it is an unquoted keyword: `c\ase` and
  // `'then' case` open no case.
  let quoted = false, plain = true;
  // Whether the words so far are a complete head or compound command, so that a word of FOLLOWERS starts the next command:
  // after `for x`, `((...))`, `[[ ... ]]`, `fi`, `done` and `esac`. `name` is where the name after `for` or `function` stands,
  // `test` whether a `[[` is open. Only unquoted words where a command starts count: in `cat do .env` all are arguments.
  let complete = false, name = -1, test = false;
  // `coproc NAME if ...` runs the compound command, but to a shell that takes no name there NAME is the program and the rest
  // its arguments: `whole` holds that second reading. So does `[[ a || cat ]] do .env`, to a shell without `[[`.
  let whole: string[] | undefined;
  const pattern = () => { const open = cases.at(-1); return open?.depth === depth && open.from !== undefined ? open : undefined; };
  // The command around a `name=(...)` being read, whose elements are data, and the open parentheses of a `[[ x =~ (a|b) ]]`.
  let array: { words: string[]; word: string } | undefined, regex = 0;
  // How deep in the array index of the word so far, `a[...]`, the text is.
  let index = 0;
  const atStart = () => words.every((item) => KEYWORDS.has(item));
  const grouped = () => groups.some((group) => group.reads);
  // Closes the innermost group that ends with `end`, and what was left open in it.
  const close = (end: string) => { const at = groups.findLastIndex((group) => group.end === end); if (at >= 0) groups.length = at; };
  // A number or a name in `[[ ... ]]` is computed, in each part that `&&`, `||` and a group split it into.
  const tested = () => { if (words.some((item) => /^-(?:eq|ne|lt|le|gt|ge|v)$/.test(item))) for (const item of words) computedLater(item); };
  const quoting = () => { if (/^(?:\d*|&)$/.test(word ?? "")) literal = true; };
  const endWord = () => {
    if (word !== undefined) {
      const bare = quoted ? undefined : word, behindHead = complete;
      // Behind a loop's name only those words do; behind the others any word but a redirect, though a shell refuses most.
      if (complete && (bare !== undefined && FOLLOWERS.has(bare) || (name !== words.length - 1 && (literal || !REDIRECT.test(word))))) { if (words.at(-1) === "]]" && !words.includes("[[")) whole ??= [...words]; const next = word, data = literal, marked = quoted; word = undefined; endCommand(false, true); word = next; literal = data; quoted = marked; }
      if (bare !== undefined && words.length > 1 && words.at(-2) === "coproc" && !array && (OPENERS.has(bare) || bare === "[[")) {
        whole ??= words; words = []; plain = true;
        if (bare === "case") closed = false;
      }
      const open = cases.at(-1);
      if (bare === "esac" && (plain || pattern()?.from === words.length)) cases.pop();
      else if (bare === "case" && plain) cases.push({ depth, head: words.length });
      else if (bare === "in" && open?.depth === depth && open.head >= 0 && words[open.head] === "case" && words.length === open.head + 2) { open.head = -1; open.from = words.length + 1; }
      const starts = plain && !pattern(), last = words.at(-1), named = name === words.length;
      complete = (named && last !== "function") || (bare === "]]" && test);
      if (starts && bare !== undefined) {
        const end = OPENERS.get(bare), group = groups.at(-1);
        // The braces of `for ((;;)) { ...; }` and `for i in 1; { ...; }` are the loop's body, and in zsh those of `if [[ a ]] { ...; }`.
        if (bare === "{" && group?.head && (behindHead || group.loop)) { group.end = "}"; group.head = false; }
        else if (end) groups.push({ end, reads: piped, head: bare !== "{" && bare !== "case", loop: bare === "for" || bare === "select" });
        // In zsh the braces of the branch before it have closed the `if`.
        if (bare === "elif" && group?.end !== "fi") groups.push({ end: "fi", reads: piped, head: true, loop: false });
        else if (bare === "elif") group!.head = true;
        if (group && (bare === "do" || bare === "then")) group.head = false;
        if (CLOSERS.has(bare)) { close(bare); complete = bare !== "}"; }
        if (/^(?:for|select|function)$/.test(bare)) name = words.length + 1;
        if (bare === "[[") test = true;
      }
      if (complete && test) { tested(); test = false; }
      // `time` with its options, and `function f`, stand before a command as a keyword does.
      plain = (plain && bare !== undefined && (KEYWORDS.has(bare) || bare === "time" || (/^-[p-]$/.test(bare) && (last === "time" || last === "-p")))) || (named && last === "function");
      quoted = false;
    }
    if (word !== undefined) { words.push(literal && REDIRECT.test(word) ? LITERAL + word : word); whole?.push(words.at(-1)!); }
    word = undefined; literal = false; index = 0;
  };
  const endCommand = (nextPiped = false, joined = false) => {
    endWord();
    if (test) tested();
    const empty = !words.length && !heredocs.length;
    if (!empty) {
      commands.push({ words, heredocs, piped, joined: pipeBefore });
    }
    if (whole && !joined) { commands.push({ words: whole, heredocs, piped, joined: pipeBefore }); whole = undefined; }
    // A line ending in `|` continues the pipeline on the next line.
    const continued = empty && piped;
    pipeBefore = nextPiped || (empty && pipeBefore);
    words = []; heredocs = []; plain = true; complete = false; name = -1; piped = nextPiped || continued || grouped();
    const open = pattern();
    if (open) open.from = 0;
  };
  const take = (inner: { commands: Command[]; closed: boolean; complex: boolean; defines: boolean; unread: boolean }) => { for (const item of inner.commands) item.substituted = true; nested.push(...inner.commands); closed &&= inner.closed; complex ||= inner.complex; defines ||= inner.defines; unread ||= inner.unread; };
  // `$(...)` in `text` from `start`, the index after `$(`: returns the index of its `)`.
  const paren = (text: string, start: number) => {
    const known = text === s ? parens.get(start) : undefined, inner = known ?? (text === s ? lex(text, start, ")", spans, failed, parens) : lex(text, start, ")"));
    if (text === s) parens.set(start, inner);
    take(inner);
    return inner.end;
  };
  // A backtick substitution, as the shell reads it: `\\`, `` \` `` and `\$` (and `\"` inside double quotes) unescaped.
  const tick = (text: string, start: number, quoted: boolean) => {
    let end = start, raw = "";
    // Where each character of `raw` stands in `text`, to place the comments found in it.
    const where: number[] = [];
    for (; end < text.length && text[end] !== "`"; end++) {
      if (text[end] === "\\" && (/[\\`$]/.test(text[end + 1] ?? "") || (quoted && text[end + 1] === '"'))) raw += text[++end];
      else raw += text[end];
      where.push(end);
    }
    if (end >= text.length) closed = false;
    const inner: [number, number][] | undefined = text === s && spans ? [] : undefined;
    take(lex(raw, 0, undefined, inner));
    for (const [from, to] of inner ?? []) spans!.push([where[from], to < raw.length ? where[to] : end]);
    return end;
  };
  const add = (text: string) => { word = `${word ?? ""}${text}`; };
  // The body of a $'...' string from `start`, after its opening quote, into `word`, decoded; the index of the closing quote. An unknown
  // escape loses its backslash in zsh and keeps it in bash, as `\\u` does in bash 3.2: `naming.kept` picks the reading. `more`: text glued to the quote belongs to the same word.
  const ansi = (start: number, more = true): number => {
    const parts: Buffer[] = [];
    let j = start, nul = false;
    for (; j < s.length && s[j] !== "'"; j++) {
      // bash ends the string at a NUL, zsh keeps it and the system ends the word there.
      if (nul) complex = true;
      if (s[j] !== "\\") { const char = String.fromCodePoint(s.codePointAt(j)!); parts.push(Buffer.from(char)); j += char.length - 1; continue; }
      const c = s[++j] ?? "";
      if (!/[0-7xc'"?\\]/.test(c) && !Object.hasOwn(ANSI, c)) {
        const unicode = /[uU]/.test(c);
        naming[unicode ? "unicode" : "unknown"] = true;
        if (naming.kept === "all" || (naming.kept && !unicode)) { if (/[CM]/.test(c)) complex = true; parts.push(Buffer.from("\\" + c)); continue; }
      }
      const digits = (/[0-7]/.test(c) ? /[0-7]{1,3}/y : c === "x" ? /[\da-f]{1,2}/iy : c === "u" ? /[\da-f]{1,4}/iy : c === "U" ? /[\da-f]{1,8}/iy : undefined);
      if (digits) {
        digits.lastIndex = /\d/.test(c) ? j : j + 1;
        const found = digits.exec(s)?.[0], code = parseInt(found ?? "", /\d/.test(c) ? 8 : 16);
        // Without digits, or past Unicode, each shell makes something else of it.
        if (found === undefined || code > 0x10ffff) { complex = true; parts.push(Buffer.from(c)); continue; }
        parts.push(/[uU]/.test(c) ? Buffer.from(String.fromCodePoint(code)) : Buffer.from([code & 255]));
        nul = (/[uU]/.test(c) ? code : code & 255) === 0;
        j = digits.lastIndex - 1;
      } else {
        // Control and meta characters are written another way in each shell.
        if (/[cCM]/.test(c)) complex = true;
        parts.push(Buffer.from(Object.hasOwn(ANSI, c) ? ANSI[c] : c));
      }
    }
    if (j >= s.length) closed = false;
    if (nul && more && !/^(?:[\s;&|()<>]|$)/.test(s[j + 1] ?? "")) complex = true;
    add(Buffer.concat(parts).toString().replaceAll("\0", ""));
    return j;
  };
  // Where the text ends differs between shells: it asks, and each word is checked as a command's start.
  const unsure = () => { complex = true; closed = false; };
  // The single-quoted `text` where the shell computes, in arithmetic or an array index: its substitutions run all the same. Shells
  // differ on whether the quotes hide a bracket in `ends`, or the end of a substitution. Read alone, so that nested ones are read once.
  const computedQuote = (text: string, ends = "") => {
    for (let j = 0; j < text.length; j++) {
      if (text.startsWith("$(", j)) j = paren(text, j + 2);
      else if (text[j] === "`") j = tick(text, j + 1, false);
      else if (ends.includes(text[j])) unsure();
    }
    if (!closed) complex = true;
  };
  // The same for text that is computed later; whether what stands before it ended is not its matter.
  const computedLater = (text: string) => { const later = laterRun(text); if (!later) return; const before = closed; closed = true; computedQuote(later); closed &&= before; };
  // `ansi` where the shell computes.
  const computedAnsi = (start: number, more = true, ends = ""): number => {
    const at = (word ?? "").length, end = ansi(start, more);
    if (end < s.length) {
      const decoded = word!.slice(at), raw = s.slice(start, end);
      computedQuote(decoded, ends);
      // zsh looks for them before it decodes.
      if (raw !== decoded) computedQuote(raw);
    }
    return end;
  };
  // The body of a double-quoted string from `start`, after its opening quote, into `word`; the index of the closing quote.
  const dquote = (start: number): number => {
    let j = start, end: number;
    for (; j < s.length && s[j] !== '"'; j++) {
      if (s[j] === "\\") { if (s[j + 1] !== "\n") add(s[j + 1] ?? ""); j++; }
      else if (s[j] === "$" && (end = dollar(j, true)) >= 0) j = end;
      else if (s.startsWith("$(", j)) { j = paren(s, j + 2); add(SUBSTITUTED); }
      else if (s[j] === "`") { j = tick(s, j + 1, true); add(SUBSTITUTED); }
      else add(s[j]);
    }
    if (j >= s.length) closed = false;
    return j;
  };
  // `${...}` from `start`, into `word`: a `"` in it opens a string of its own, even inside double quotes, and `'` quotes only outside them. The index of its `}`.
  const braced = (start: number, inQuotes: boolean): number => {
    add("${");
    let j = start + 2, end: number;
    // Where an index opens, and how deep in it `j` is; the offset of `${x:1}` is computed to the end, as an index is.
    const head = /^[#!=~^+]*(?:\([^\s'"`{}]*?\)(?=[\w$@*?!-]))?(?:\w+|[@*?!-])?(\[|:(?![-=?+]))?/.exec(s.slice(j, j + 200)), nested = /^\$[{(]/.test(s.slice(j + (head?.[0].length ?? 0), j + 202)), open = head?.[1] === "[" ? j + head[0].length - 1 : -1;
    // `${x:=text}` stores the text.
    const stores = /^\w+:{0,2}=/.test(s.slice(j, j + 200)) ? word!.length : -1;
    let index = head?.[1] === ":" ? Infinity : 0;
    for (; j < s.length; j++) {
      const d = s[j];
      if (d === "}") { if (stores >= 0) computedLater(word!.slice(stores)); add(d); return j; }
      if (d === "\\") { if (s[j + 1] !== "\n") add(s[j + 1] ?? ""); j++; }
      else if (d === '"') j = dquote(j + 1);
      else if (d === "'" && !inQuotes) {
        const close = s.indexOf("'", j + 1);
        if (close < 0) { closed = false; add(s.slice(j + 1)); return s.length; }
        if (index) computedQuote(s.slice(j + 1, close));
        add(s.slice(j + 1, close)); j = close;
      }
      else if (d === "$" && s[j + 1] === "'" && !inQuotes) j = (index ? computedAnsi : ansi)(j + 2, false);
      else if (d === "$" && (end = dollar(j, inQuotes)) >= 0) j = end;
      else if (s.startsWith("$(", j)) { j = paren(s, j + 2); add(SUBSTITUTED); }
      else if (d === "`") { j = tick(s, j + 1, inQuotes); add(SUBSTITUTED); }
      else {
        if (d === "[" && (index || j === open || (nested && /[})]/.test(s[j - 1])))) index++;
        else if (d === "]" && index && !--index && /^:(?![-=?+])/.test(s.slice(j + 1, j + 3))) index = Infinity;
        add(d);
      }
    }
    closed = false;
    return j;
  };
  // How many arithmetic expressions are open.
  let computing = 0;
  // An arithmetic expression, from the index after its opener: `((...))` and `$((...))` (kind "("), or `$[...]` (kind "["). `<<` shifts there and
  // starts no heredoc, and only its substitutions run, so they alone become commands. The index of its last character; -1,
  // with nothing taken, when it is none (`((a); b)` is two subshells).
  const arithmetic = (from: number, kind: "(" | "["): number => {
    if (failed.has(from)) return -1;
    const mark = nested.length, wasClosed = closed, wasComplex = complex, wasUnread = unread, saved = word;
    const close = kind === "(" ? ")" : "]";
    let level = 0;
    computing++;
    for (let j = from, end = -1; j < s.length; j++) {
      const d = s[j];
      if (d === "\\") j++;
      else if (s.startsWith("$'", j) && (end = computedAnsi(j + 2, false, kind + close)) < s.length) j = end;
      else if (d === "'") { const quote = s.indexOf("'", j + 1); if (quote < 0) break; computedQuote(s.slice(j + 1, quote), kind + close); j = quote; }
      else if (d === '"') { j = dquote(j + 1); if (j >= s.length) break; }
      else if (d === "$" && (end = dollar(j, true)) >= 0) {
        // bash counts a bracket inside `${...}` towards the end of `$[...]`.
        const inner = s.slice(j + 1, end);
        if (kind === "[" && s[j + 1] === "{" && inner.split("[").length !== inner.split("]").length) unsure();
        j = end;
      }
      else if (s.startsWith("$(", j)) j = paren(s, j + 2);
      else if (d === "`") j = tick(s, j + 1, false);
      else if (d === kind) level++;
      else if (d === close) {
        if (level) level--;
        else if (kind === "[" || s[j + 1] === ")") {
          // bash 3.2 and zsh compute an index again without its backslashes. What is not escaped was read above, and the outermost reads for those in it.
          const inner = s.slice(from, j);
          if (!--computing && /\\[$`]/.test(inner)) computedLater(inner.replace(/\\([^])|\$\(|`/g, (_, escaped) => escaped ?? " "));
          word = saved; return kind === "[" ? j : j + 1;
        }
        else break;
      }
    }
    computing--;
    nested.length = mark; closed = wasClosed; complex = wasComplex; unread = wasUnread; word = saved;
    failed.add(from);
    return -1;
  };
  // A `$((`, `$[` or `${` at `j`, into `word`: the index of its last character, or -1 when none starts there.
  const dollar = (j: number, inQuotes: boolean): number => {
    const end = s.startsWith("$((", j) ? arithmetic(j + 3, "(") : s.startsWith("$[", j) ? arithmetic(j + 2, "[") : s.startsWith("${", j) ? braced(j, inQuotes) : -1;
    if (end >= 0 && !s.startsWith("${", j)) add(SUBSTITUTED);
    return end;
  };
  let i = from, at = -1;
  for (; i < s.length; i++) {
    const c = s[i];
    // A backslash-newline joins lines and quotes nothing.
    if (/['"]/.test(c) || (c === "\\" && s[i + 1] !== "\n") || (c === "$" && s[i + 1] === "'")) quoted = true;
    // Inside a regex group or an array, what would end a command is a syntax error to the shell: such text fails closed.
    if (regex) {
      if (/[()| ]/.test(c)) { add(c); regex += c === "(" ? 1 : c === ")" ? -1 : 0; continue; }
      if (/[;&<>\n]/.test(c)) { closed = false; regex = 0; }
    } else if (c === "(" && words.at(-1) === "=~" && words.includes("[[")) { add(c); regex = 1; continue; }
    if (array) {
      if (c === ")") {
        endWord();
        for (const item of new Set(words)) computedLater(item);
        ({ words, word } = array); array = undefined;
        // zsh runs text glued to the ")" as a command, bash joins it to the word or refuses it.
        let next = i + 1;
        while (s.startsWith("\\\n", next)) next += 2;
        if (next < s.length && !/[\s;&|()<>]/.test(s[next])) complex = true;
        continue;
      }
      if (c === "\n" && !pending.length) { endWord(); continue; }
      if (/[;|&(\n]/.test(c) || (/[<>]/.test(c) && s[i + 1] !== "(")) { closed = false; words = [...array.words, array.word, ...words]; array = undefined; }
    } else if (c === "(" && word !== undefined && !quoted && /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=$/.test(word)) { array = { words, word: `${word}()` }; words = []; word = undefined; plain = false; continue; }
    if (c === "[" && (index || (!quoted && (word === undefined ? array : /^[A-Za-z_]\w*$/.test(word))))) index++;
    else if (c === "[" && /\$[#+]?(?:\w+|[@*?])$/.test((word ?? "").slice(-200))) index++;
    else if (c === "]" && index) index--;
    if (c === "[" && !unread && !quoted && (word === undefined ? array : /^[A-Za-z_]\w*$/.test(word)) && !pattern()) {
      INDEX.lastIndex = i;
      unread = !INDEX.test(s) && (!!array || assignable(words));
    }
    // A case's patterns (`a|*)`, `(b)`) are no commands; a substitution in one still is.
    if (c === "(" && word === undefined && pattern()?.from === words.length) continue;
    if ((c === "|" || c === ")") && pattern()) {
      endWord();
      const open = pattern();
      if (open) { if (c === ")") { words.length = open.from!; open.from = undefined; endCommand(); piped = grouped(); } continue; }
    }
    if (c === ")" && cases.length && cases.at(-1)!.depth === depth && !(word === "esac" && atStart())) { endCommand(); piped = grouped(); continue; }
    if (c === until && depth === 0) { endCommand(); return { commands: [...commands, ...nested], end: i, closed, complex, defines, unread }; }
    if (c === "\\") { if (s[i + 1] !== "\n") { quoting(); word = `${word ?? ""}${s[i + 1] ?? ""}`; } i++; }
    else if (c === "'") {
      quoting();
      const end = s.indexOf("'", i + 1);
      if (end < 0) { closed = false; word = `${word ?? ""}${s.slice(i + 1)}`; i = s.length; }
      else { if (index) computedQuote(s.slice(i + 1, end)); word = `${word ?? ""}${s.slice(i + 1, end)}`; i = end; }
    } else if (c === "$" && s[i + 1] === "'") {
      quoting();
      i = (index ? computedAnsi : ansi)(i + 2);
    } else if (c === "$" && s[i + 1] === '"') continue;
    else if (c === '"') {
      quoting();
      word ??= "";
      i = dquote(i + 1);
    } else if (c === "$" && (at = dollar(i, false)) >= 0) {
      // Whether a bracket inside `${...}` counts for the regex group around it differs between shells.
      if (regex && s[i + 1] === "{") { let level = 0; for (const d of s.slice(i, at)) if (d === "(") level++; else if (d === ")" && --level < 0) break; if (level) unsure(); }
      i = at;
    }
    // A `((` where a command starts is an arithmetic command, `for ((;;))` a loop's.
    else if (c === "(" && s[i + 1] === "(" && word === undefined && (atStart() || (words.length === 1 && words[0] === "for")) && (at = arithmetic(i + 2, "(")) >= 0) { word = "(("; i = at; endWord(); complete = true; }
    else if ((c === "$" || c === "<" || c === ">") && s[i + 1] === "(") {
      // `>(...)` reads what its command writes there, as a pipe's reader does.
      const first = nested.length;
      i = paren(s, i + 2);
      if (c === ">") for (const item of nested.slice(first)) item.piped = true;
      word = `${word ?? ""}${SUBSTITUTED}`;
    }
    else if (c === "`") { i = tick(s, i + 1, false); word = `${word ?? ""}${SUBSTITUTED}`; }
    else if (c === "#" && word === undefined) { const end = s.indexOf("\n", i); spans?.push([i, end < 0 ? s.length : end]); i = (end < 0 ? s.length : end) - 1; }
    // A here-string's word is its body: `<<<` stands alone, so the body is the next word, as the shell reads it. A
    // number before it is the fd it feeds (`3<<<x`), so it is no word of its own.
    else if (s.startsWith("<<<", i)) {
      if (word !== undefined && !literal && /^\d+$/.test(word)) { words.push(`${word}<<<`); word = undefined; } else { endWord(); words.push("<<<"); }
      i += 2;
    }
    else if (c === "<" && s.startsWith("<<", i)) {
      const match = heredocDelimiter(s, i + 2);
      if (!match) { word = `${word ?? ""}<<`; i++; continue; }
      // A number before it is the fd it feeds (`3<<EOF`), no word of its own; the body is still checked as input.
      if (word !== undefined && !literal && /^\d+$/.test(word)) word = undefined;
      endWord();
      // A delimiter that is no plain word (`'E O F'`, `$x`) may end the body where this cannot tell.
      complex ||= !match.simple;
      // Any quoting in the delimiter word keeps the body literal; otherwise it expands.
      pending.push({ delimiter: match.delimiter, strip: match.strip, expand: !match.quoted, into: heredocs });
      i = match.end - 1;
    } else if (c === "\n") {
      endCommand();
      let position = i + 1;
      for (const heredoc of pending.splice(0)) {
        const lines: string[] = [];
        let ended = false;
        while (position < s.length && !ended) {
          const newline = s.indexOf("\n", position), lineEnd = newline < 0 ? s.length : newline;
          const line = s.slice(position, lineEnd);
          position = lineEnd + 1;
          if ((heredoc.strip ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) ended = true;
          else lines.push(line);
        }
        closed &&= ended;
        const body = lines.join("\n");
        if (heredoc.expand) for (let k = 0; k < body.length; k++) {
          if (body[k] === "\\") k++;
          else if (body.startsWith("$(", k)) k = paren(body, k + 2);
          else if (body[k] === "`") k = tick(body, k + 1, false);
        }
        heredoc.into.push(body);
      }
      i = position - 1;
    } else if (c === "&" && ((word !== undefined && !literal && /^(?:\d*|&)[<>]+$/.test(word)) || s[i + 1] === ">")) {
      // `&>` and `&>>` start a redirect, so they end the word before them, as in `sh&>/dev/null`. The word, not the
      // previous character, tells `>&`, so a backslash-newline between them still joins them.
      if (s[i + 1] === ">" && !(word !== undefined && /[<>]$/.test(word))) endWord();
      word = `${word ?? ""}${c}`;
    }
    // `>|` writes over a file, as `>` does, and zsh's `>&|` writes both streams; neither is a pipe.
    else if (c === "|" && word !== undefined && !literal && /^(?:\d*|&)>>?&?$/.test(word)) word += c;
    // zsh's `>!` and `>&!` write over a file as `>|` does; `!` ends no word, so only the redirect word is checked here.
    else if (c === "!" && word !== undefined && !literal && /^(?:\d*|&)>>?&?$/.test(word)) word += c;
    else if (c === "|") { const pipe = s[i + 1] !== "|"; if (s[i + 1] === "|" || s[i + 1] === "&") i++; endCommand(pipe); }
    else if (c === "(") { defines ||= word !== undefined || !atStart(); depth++; const reads: boolean = piped && !words.length && word === undefined; endCommand(); groups.push({ end: ")", reads, head: false, loop: false }); piped = piped || reads || grouped(); }
    else if (c === ")") { depth = Math.max(0, depth - 1); endCommand(); close(")"); piped = grouped(); }
    else if (c === ";" || c === "&") {
      const open = cases.at(-1), next = c === ";" && /[;&]/.test(s[i + 1] ?? "") && open?.depth === depth && open.head < 0;
      const single = s[i + 1] !== c;
      if (!single) i++;
      endCommand();
      if (single) test = false;
      // `;;`, `;&` and `;;&` end a branch: a pattern or `esac` follows.
      if (next) open!.from = 0;
    }
    else if (c === " " || c === "\t") endWord();
    // `<` and `>` end the word before them, as in `sh>/dev/null`, unless it is the redirect's own fd or operator.
    else if ((c === "<" || c === ">") && word !== undefined && (literal || !/^(?:\d*|&)(?:[<>]+&?)?$/.test(word))) { endWord(); word = c; }
    else word = `${word ?? ""}${c}`;
  }
  if (array) words = [...array.words, array.word, ...words];
  endCommand();
  if (until || pending.length || array || regex) closed = false;
  for (const heredoc of pending) heredoc.into.push("");
  return { commands: [...commands, ...nested], end: i, closed, complex, defines, unread };
}

/** Where the comments of `command` stand, as [from, to) index pairs; each ends before its newline. */
export function commentSpans(command: string): [number, number][] {
  const spans: [number, number][] = [];
  lex(command, 0, undefined, spans);
  return spans;
}

/**
 * The heredoc delimiter word after `<<` at `at`, read as the shell reads a word: quotes and escapes removed, up to an
 * unquoted blank or operator. `simple` when it is a plain word, quoted or not; undefined when no word follows.
 */
function heredocDelimiter(s: string, at: number): { delimiter: string; strip: boolean; quoted: boolean; simple: boolean; end: number } | undefined {
  const strip = s[at] === "-";
  let j = strip ? at + 1 : at, delimiter = "", quoted = false, simple = true;
  while (s[j] === " " || s[j] === "\t") j++;
  const begin = j;
  for (; j < s.length && !/[\s<>;&|()]/.test(s[j]); j++) {
    const c = s[j];
    if (c === "\\") { quoted = true; if (s[j + 1] === undefined || s[j + 1] === "\n") simple = false; delimiter += s[++j] ?? ""; }
    else if (c === "'" || c === '"') {
      quoted = true;
      const close = s.indexOf(c, j + 1);
      if (close < 0) { simple = false; delimiter += s.slice(j + 1); j = s.length; break; }
      const inner = s.slice(j + 1, close);
      if (c === '"' && /[$`\\]/.test(inner)) simple = false;
      delimiter += inner;
      j = close;
    } else { if (c === "$" || c === "`") simple = false; delimiter += c; }
  }
  if (j === begin) return undefined;
  return { delimiter, strip, quoted, simple: simple && /^[\w.@%+:,\/=!-]+$/.test(delimiter), end: j };
}

/** What runs code in a command: a shell, an interpreter or a file run by its path, with the words after it and the scripts its wrappers run. */
export type Runner = { reads: boolean; program: string; args: readonly string[]; scripts: readonly string[] };
/**
 * What `codeRunner` and `fetches` have found so far, in one walk or for one question. The tails of nested runners are the same words over and over
 * (`uv run uv run ls`), so each distinct list is answered once: `ids` numbers the lists, from a word and the number of what follows it.
 */
export type Seen = { ids: Map<string, number>; runners: Map<number, Runner | undefined>; fetched: Map<string, boolean> };
export const unseen = (): Seen => ({ ids: new Map(), runners: new Map(), fetched: new Map() });

/** A redirect operator whose target is the next word, as `>` in `> out.txt`. */
export const BARE_REDIRECT = /^(?:\d*|&)[<>]+(?:&[|!]?|[|!])?$/;
/** What of `text`, once a shell computes it as a number or a variable's name, may run: all from its first array index, when a whole substitution is there. */
export const laterRun = (text: string) => {
  const from = text.replaceAll(SUBSTITUTED, ""), at = from.search(/\w\[/), rest = at < 0 ? "" : from.slice(at), open = rest.indexOf("$(");
  return (open >= 0 && rest.lastIndexOf(")") > open) || rest.indexOf("`") < rest.lastIndexOf("`") ? rest : "";
};
/** The start of an assignment to an array element, `name[0]=x`. */
export const SUBSCRIPT = /^[A-Za-z_]\w*\[/;
/** Where the assignment `name[0]=x` at `index` ends, -1 when none starts there; spaces in the subscript split it (`a[ 0 ]=x`). */
const subscriptEnd = (words: readonly string[], index: number) => SUBSCRIPT.test(words[index]) ? words.findIndex((word, at) => at >= index && /\]\+?=/.test(word)) : -1;
export const start = (words: readonly string[]) => {
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    // `function name { ... }` declares, and its body runs where it is called.
    if (word === "function") index += 2;
    // A redirect may stand before the program, as `2>/dev/null git push`.
    else if (REDIRECT.test(word)) index += BARE_REDIRECT.test(word) ? 2 : 1;
    // `{fd}>file` names the descriptor it opens.
    else if (/^\{\w+\}$/.test(word) && REDIRECT.test(words[index + 1] ?? "")) index++;
    else if (KEYWORDS.has(word) || ASSIGNMENT.test(word)) index++;
    else if (subscriptEnd(words, index) >= 0) index = subscriptEnd(words, index) + 1;
    else break;
  }
  return index;
};
export const baseName = (word: string) => word.replace(/^.*\//, "");
// macOS paths ignore case: `/ETC`, `~/library/launchagents` and `.GIT` name the same files, and `Sudo` runs sudo.
export const FOLDS = process.platform === "darwin";
/** `text` as a file system that ignores case compares it; upper case first, since `ſudo` names sudo too. */
export const foldCase = (text: string) => FOLDS ? text.toUpperCase().toLowerCase() : text;
/** Builtins that act on the shell alone: in another case they are not the builtin, and no program does their work. */
const SHELL_ONLY: ReadonlySet<string> = new Set(["cd", "chdir", "pushd", "popd", "eval", "exec", "builtin", "source", "trap", "set", "export", "declare", "typeset", "local", "readonly"]);
/**
 * How `programName` reads: `asWritten` keeps the case, and `cased` then tells that folding would have changed a name. How `lex` reads $'...':
 * `kept` says which escapes keep their backslash, those no shell knows or `\\u` too, and `unknown` and `unicode` tell that there were such.
 */
export const naming = { asWritten: false, cased: false, kept: "" as "" | "unknown" | "all", unknown: false, unicode: false };
/** The program `word` runs, by the name the guards know it by. */
export const programName = (word: string) => {
  const name = baseName(word), folded = foldCase(name);
  if (folded === name || SHELL_ONLY.has(folded)) return name;
  naming.cased = true;
  return naming.asWritten ? name : folded;
};
/** `words` without redirects and their targets, so a `2> /dev/null` reads as no operand. */
export const unredirected = (words: readonly string[]) => {
  const kept: string[] = [];
  for (let index = 0; index < words.length; index++) {
    if (REDIRECT.test(words[index])) { if (BARE_REDIRECT.test(words[index])) index++; }
    else kept.push(words[index]);
  }
  return kept;
};
/**
 * Words as `env -S` splits its text: at unquoted blanks and `\_`, with quotes and backslash escapes, and no `;` or `|`
 * of the shell's. A word starting with an unescaped `#`, or a `\c`, ends the text; `${NAME}` keeps its `$`, so the word
 * counts as computed.
 */
function splitWords(value: string) {
  const words: string[] = [], text = value.replaceAll(LITERAL, "");
  let word: string | undefined, quote = "";
  const ESCAPES: Record<string, string> = { f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "#": "#", $: "$", '"': '"', "'": "'", "\\": "\\" };
  for (let i = 0; i < text.length; i++) {
    const c = text[i], next = text[i + 1];
    if (quote === "'") { if (c === "'") quote = ""; else if (c === "\\" && (next === "'" || next === "\\")) word += text[++i]; else word += c; continue; }
    if (c === "\\" && next !== undefined) {
      i++;
      if (next === "c" && !quote) break;
      if (next === "_") { if (quote) word = (word ?? "") + " "; else { if (word !== undefined) words.push(word); word = undefined; } continue; }
      word = (word ?? "") + (ESCAPES[next] ?? next);
      continue;
    }
    if (quote === '"') { if (c === '"') quote = ""; else word += c; continue; }
    if (c === "'" || c === '"') { quote = c; word ??= ""; }
    else if (/\s/.test(c)) { if (word !== undefined) words.push(word); word = undefined; }
    else if (c === "#" && word === undefined) break;
    else word = (word ?? "") + c;
  }
  if (word !== undefined) words.push(word);
  // env passes them as arguments: a `>` among them is no redirect.
  return words.map((item) => REDIRECT.test(item) ? LITERAL + item : item);
}

type Unwrapped = { command?: readonly string[]; scripts: string[]; writes: string[]; chdir: string[]; replace?: string; hidden?: true };
/**
 * The command wrapper `name` runs from its words `args`, the shell scripts it runs (`flock f -c '...'`), the files it
 * writes (`time -o f`), the directories it runs in (`env -C d`) and xargs's replace string (`-I {}`); env's `-S` text is
 * split into its words in place, as env does. Undefined when an option is not in the wrapper's table, or a word that
 * may be an option or its value is computed (`timeout $opt 1 cmd`): the caller then checks every tail.
 */
function unwrap(name: string, args: readonly string[]): Unwrapped | undefined {
  const spec = Object.hasOwn(WRAPPER_SPECS, name) ? WRAPPER_SPECS[name] : undefined;
  if (!spec) return undefined;
  const words = [...args], result: Unwrapped = { scripts: [], writes: [], chdir: [] }, assignments: string[] = [];
  let positional = spec.positional ?? 0, options = true, script = false;
  // A valued option's value: env's -S text is spliced in as words, a script option's value is the command it runs.
  const split = (option: string, at: number, value: string) => {
    // Text the shell expands first (`env -S "A=$S"`) may hold any words: the command is hidden.
    if (name === "env" && (option === "S" || option === "--split-string")) { if (computed(value)) result.hidden = true; else words.splice(at + 1, 0, ...splitWords(value)); }
    // env changes directory once, to its last -C; nested envs each move from where the outer one left.
    if (name === "env" && (option === "C" || option === "--chdir")) result.chdir = [value];
    if (name === "xargs" && (option === "I" || option === "J" || option === "--replace")) result.replace = value;
    if (spec.writes?.includes(option)) result.writes.push(value);
    if (spec.script?.includes(option)) { result.scripts.push(value); script = true; }
  };
  // getopt_long takes a unique prefix of a long option (`timeout --pres`).
  const longs = [...spec.long ?? [], ...spec.longValued ?? [], ...spec.longOptional ?? []];
  const full = (option: string) => { const named = longsOf(option, longs); return named.length === 1 ? named[0] : undefined; };
  // `command -v x` and `-V` only look the name up.
  if (name === "command" && /^-[a-zA-Z]*[vV]/.test(words.find((word) => !word.startsWith("-") || /[vV]/.test(word)) ?? "")) return result;
  for (let index = 0; index < words.length; index++) {
    if (script) return result;
    const word = words[index];
    // env takes any `name=value` before its command as a variable; one named like a shell variable stays with the
    // command, so a variable that runs code is still seen there.
    if (name === "env" && /^[^=-][^=]*=/.test(word) && !computed(word.slice(0, word.indexOf("=")).replace(/\[\w*\]\+?$/, ""))) { if (ASSIGNMENT.test(word) || SUBSCRIPT.test(word)) assignments.push(word); options = false; continue; }
    // `time` is a word of the shell, so an assignment may follow it.
    if (name === "time" && subscriptEnd(words, index) >= 0) return { ...result, command: words.slice(index) };
    if ((options || positional > 0) && computed(word)) return undefined;
    if (options && word === "--") { options = false; continue; }
    if (options && ((name === "env" && word === "-") || (name === "nice" && /^-\d+$/.test(word)))) continue;
    if (options && word.startsWith("--")) {
      const equals = word.indexOf("="), option = full(equals < 0 ? word : word.slice(0, equals));
      if (option === undefined) return undefined;
      if (spec.longOptional?.includes(option)) { if (name === "xargs" && option === "--replace") result.replace = equals < 0 ? "{}" : word.slice(equals + 1); continue; }
      if (spec.long?.includes(option)) { if (equals >= 0) return undefined; continue; }
      const at = equals < 0 ? ++index : index;
      // A computed value is fine where its use is recorded, as for a short option.
      if (equals < 0 && computed(words[at] ?? "") && !spec.writes?.includes(option) && !(name === "env" && option === "--split-string")) return undefined;
      split(option, at, equals < 0 ? words[at] ?? "" : word.slice(equals + 1));
      continue;
    }
    if (options && word.length > 1 && word.startsWith("-")) {
      for (let k = 1; k < word.length; k++) {
        const c = word[k];
        if (spec.flags?.includes(c)) continue;
        if (spec.glued?.includes(c)) { if (name === "xargs" && c === "i") result.replace = word.slice(k + 1) || "{}"; break; }
        if (!spec.valued?.includes(c)) return undefined;
        const glued = k + 1 < word.length, at = glued ? index : ++index;
        // A computed value is fine where its use is recorded: a written file, env's split text.
        if (!glued && computed(words[at] ?? "") && !spec.writes?.includes(c) && !(name === "env" && c === "S")) return undefined;
        split(c, at, glued ? word.slice(k + 1) : words[at] ?? "");
        break;
      }
      continue;
    }
    if (positional > 0) { positional--; continue; }
    return { ...result, command: [...assignments, ...words.slice(index)] };
  }
  if (assignments.some((word) => SUBSCRIPT.test(word))) result.hidden = true;
  return result;
}

/** A file a wrapper writes, with the `env -C` directories of the layers outside it, where its relative path resolves. */
type Write = { target: string; chdir: readonly string[] };
/**
 * The command `words` runs once its wrappers are peeled, with the assignments before each layer kept in front (so
 * `env LD_PRELOAD=x command ls` keeps its variable), the scripts wrappers run, and whether xargs adds words read from its
 * input. Undefined when a wrapper's options are not all in its table: the caller then checks every tail.
 */
export function peel(command: readonly string[]): { words: readonly string[]; scripts: string[]; writes: Write[]; chdir: string[]; xargs: boolean; hidden: boolean } | undefined {
  let words: readonly string[] = unredirected(command);
  const scripts: string[] = [], writes: Write[] = [], chdir: string[] = [], assignments: string[] = [];
  let xargs = false, hidden = false;
  for (let depth = 0; depth < 32; depth++) {
    const at = start(words), name = programOf(words);
    for (let index = 0; index < at; index++) {
      const end = subscriptEnd(words, index);
      if (end >= 0) { assignments.push(words.slice(index, end + 1).join(" ")); index = end; }
      else if (ASSIGNMENT.test(words[index])) assignments.push(words[index]);
    }
    if (!WRAPPERS.has(name)) return { words: [...assignments, ...words.slice(at)], scripts, writes, chdir, xargs, hidden };
    const inner = unwrap(name, words.slice(at + 1));
    if (!inner) return undefined;
    scripts.push(...inner.scripts);
    hidden ||= !!inner.hidden;
    writes.push(...inner.writes.map((target) => ({ target, chdir: [...chdir] })));
    chdir.push(...inner.chdir);
    // Under xargs, a wrapper that names no command runs the first word read from the input (`xargs env`), and words
    // holding the replace string are replaced by input (`xargs -I status git status`).
    const command = inner.command ?? (xargs ? [XARGS_INPUT] : []);
    // The utility name itself is never replaced (`xargs -I cat cat cat` runs cat).
    words = inner.replace === undefined ? command : command.map((word, index) => index > start(command) && word.includes(inner.replace!) ? XARGS_INPUT : word);
    xargs ||= name === "xargs";
  }
  return undefined;
}
/** A word xargs reads from its input. */
export const XARGS_INPUT = "$xargs";
/** The word stdin is redirected from (`< a.sh`, `0< a.sh`, `< <(...)`); not a heredoc, here-string, `<&` or `<>`. */
export const stdinFrom = (words: readonly string[]) => {
  for (let index = 0; index < words.length; index++) {
    const match = /^0*<(?![<&>])(.*)$/.exec(words[index]);
    if (match) return match[1] || words[index + 1] || SUBSTITUTED;
  }
  return undefined;
};
/** The bodies of `<<< body`, which the command reads as its input, as a heredoc's. */
export const hereStrings = (words: readonly string[]) => words.flatMap((word, index) => /^0*<<<$/.test(word) && index + 1 < words.length ? [words[index + 1]] : []);
/** Whether `name[0]=x` stands before the program; ASSIGNMENT leaves it out. */
export const subscripted = (words: readonly string[]) => words.slice(0, start(words)).some((word) => SUBSCRIPT.test(word));
export const programOf = (words: readonly string[]) => programName(words[start(words)] ?? "");
/**
 * The long options of `longs` that `arg` may name, as getopt_long and git read it: the exact one, else every one it is a
 * prefix of (`--forc` for `--force`), with any `=value` dropped. A check for a risky option counts every candidate, so
 * an ambiguous prefix fails closed.
 */
const longsOf = (arg: string, longs: readonly string[]) => {
  const option = arg.split("=")[0];
  if (!/^--./.test(option)) return [];
  return longs.includes(option) ? [option] : longs.filter((long) => long.startsWith(option));
};
/** True when `arg` may name one of `longs`, a unique prefix of it included. */
export const names = (arg: string, ...longs: string[]) => longsOf(arg, longs).length > 0;
/** A word the shell may turn into other words: an expansion, a substitution, a glob or a brace list. */
export const computed = (word: string) => /[$*?[`]|\{[^}]*(?:,|\.\.)/.test(word);

/** The values of `name`'s option `short` (`-o f`, `-of`, bundled last as `-so f`) or one of `longs` (`--output f`, `--output=f`, a prefix). */
export function optionValues(args: readonly string[], short: string, longs: readonly string[]) {
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    if (longsOf(arg, longs).length) values.push(arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++index] ?? "");
    else if (short && /^-[a-zA-Z]/.test(arg) && arg.slice(1).includes(short)) { const rest = arg.slice(arg.indexOf(short, 1) + 1); values.push(rest || (args[++index] ?? "")); }
  }
  return values;
}
