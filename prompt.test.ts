import assert from "node:assert/strict";
import test from "node:test";
import { initTheme, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { askPerson, questionView } from "./prompt.ts";

initTheme("dark");
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const KEYS: Record<string, string> = { up: "tui.select.up", down: "tui.select.down", enter: "tui.select.confirm", esc: "tui.select.cancel", pageDown: "tui.select.pageDown", pageUp: "tui.select.pageUp" };
const keys = { matches: (data: string, id: string) => KEYS[data] === id } as unknown as KeybindingsManager;
const room = () => 100;
const question = { title: "Allow pushing to a remote?", command: `git push --force origin ${"branch-".repeat(20)}end\nsecond line`, advice: ["Jev says ask (allow 0.32)"], options: ["Deny once", "Allow once", "Deny for this session"] };

test("the question shows the whole command and fits any width", () => {
  const view = questionView(question, theme, keys, () => {}, () => {}, room);
  for (const width of [20, 60, 120]) {
    const lines = view.render(width);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    const command = lines.filter((line) => line.includes("┃")).map((line) => line.replace(/^ ┃ /, "")).join("").replace(/\s/g, "");
    assert.equal(command, question.command.replace(/\s/g, ""));
  }
  // Too few rows for the question: what is shown instead fits as well.
  for (const line of questionView(question, theme, keys, () => {}, () => {}, () => 8).render(10)) assert.ok(visibleWidth(line) <= 10, line);
  // Too few columns: nothing but the first answer can be picked, as the command would be cut.
  const picked: (string | undefined)[] = [], narrow = questionView({ ...question, command: "漢字" }, theme, keys, (choice) => picked.push(choice), () => {}, room);
  for (const width of [1, 2, 3, 4]) {
    for (const line of narrow.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    for (const input of ["down", "enter"]) narrow.handleInput!(input);
  }
  assert.deepEqual(picked, Array(4).fill("Deny once"));
});

test("the first option is preselected, the arrows move within the list, and Esc picks nothing", () => {
  const picked: (string | undefined)[] = [];
  const view = questionView(question, theme, keys, (choice) => picked.push(choice), () => {}, room);
  view.render(80);
  const press = (...inputs: string[]) => { for (const input of inputs) view.handleInput!(input); };
  press("up", "enter", "down", "enter", "down", "down", "enter", "esc");
  assert.deepEqual(picked, ["Deny once", "Allow once", "Deny for this session", undefined]);
});

test("a question that does not fit is read page by page, and only the safe answer can be picked before its end was shown", () => {
  const rules = Array.from({ length: 60 }, (_, index) => "Bash(npm run task-" + index + " *)"), picked: (string | undefined)[] = [];
  let rows = 24;
  const open = () => questionView({ title: "60 rules", command: rules.join("\n"), advice: ["From a file"], options: ["Close", "Accept"] }, theme, keys, (choice) => picked.push(choice), () => {}, () => rows);
  const view = open(), seen = new Set<string>();
  const draw = (width = 80) => { const lines = view.render(width); assert.ok(lines.length <= rows, String(lines.length)); return lines.join("\n"); };
  const press = (...inputs: string[]) => { for (const input of inputs) view.handleInput!(input); };
  let pages = 0;
  for (let text = draw(); ; text = draw()) {
    for (const rule of rules) if (text.includes(rule)) seen.add(rule);
    assert.match(text, /Lines \d+-\d+ of 62/);
    if (seen.size === rules.length && text.includes("From a file")) break;
    press("down", "enter");
    assert.equal(picked.at(-1), "Close", "page " + pages);
    // The second key comes before the next page is drawn: it skips nothing.
    press("pageDown", "pageDown");
    assert.ok(++pages < 20);
  }
  press("down", "enter");
  assert.equal(picked.at(-1), "Accept");
  // Lines wrap anew at another width, so they are to be read again.
  draw(40);
  press("enter");
  assert.equal(picked.at(-1), "Close");
  rows = 8;
  assert.match(draw(), /too small/);
  press("down", "enter");
  assert.equal(picked.at(-1), "Close");
});

test("a question longer than the room beside Pi's own lines opens over the window, as the rules of a project always do", async () => {
  const opened = async (asked: object) => { let overlay: unknown; await askPerson({ mode: "tui", ui: { theme, custom: async (_factory: Function, options: any) => { overlay = options.overlay; } } as never }, { ...question, ...asked }, new AbortController().signal); return overlay; };
  const { rows } = process.stdout;
  try {
    process.stdout.rows = 60;
    assert.deepEqual([await opened({}), await opened({ command: "x\n".repeat(60) }), await opened({ window: true })], [undefined, true, true]);
  } finally { process.stdout.rows = rows; }
});

test("in the terminal the question is Pi's custom component, closed by the signal; an RPC client gets the plain dialog", async () => {
  let blocked: unknown;
  const custom = (factory: Function, options: { blocked: unknown }) => new Promise((resolve) => { blocked = options.blocked; factory({ requestRender: () => {}, terminal: { rows: 24 } }, theme, keys, resolve); });
  const abort = new AbortController();
  const asked = askPerson({ mode: "tui", ui: { custom, theme } as never }, question, abort.signal);
  abort.abort();
  assert.equal(await asked, undefined);
  assert.deepEqual(blocked, { kind: "permission", message: question.title });
  assert.equal(await askPerson({ mode: "tui", ui: {} as never }, question, abort.signal), undefined, "an aborted signal opens nothing");
  const select = async (title: string, options: string[]) => { assert.ok(title.endsWith(question.command)); return options[1]; };
  assert.equal(await askPerson({ mode: "rpc", ui: { select } as never }, question, new AbortController().signal), "Allow once");
});
