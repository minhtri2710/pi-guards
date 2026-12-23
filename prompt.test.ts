import assert from "node:assert/strict";
import test from "node:test";
import { initTheme, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { askPerson, questionView } from "./prompt.ts";

initTheme("dark");
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const KEYS: Record<string, string> = { up: "tui.select.up", down: "tui.select.down", enter: "tui.select.confirm", esc: "tui.select.cancel" };
const keys = { matches: (data: string, id: string) => KEYS[data] === id } as unknown as KeybindingsManager;
const question = { title: "Allow pushing to a remote?", command: `git push --force origin ${"branch-".repeat(20)}end\nsecond line`, advice: ["Jev says ask (allow 0.32)"], options: ["Deny this time", "Allow", "Deny for this session"] };

test("the question shows the whole command and fits any width", () => {
  const view = questionView(question, theme, keys, () => {}, () => {});
  for (const width of [20, 60, 120]) {
    const lines = view.render(width);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    const command = lines.filter((line) => line.includes("┃")).map((line) => line.replace(/^ ┃ /, "")).join("").replace(/\s/g, "");
    assert.equal(command, question.command.replace(/\s/g, ""));
  }
});

test("the first option is preselected, the arrows move within the list, and Esc picks nothing", () => {
  const picked: (string | undefined)[] = [];
  const view = questionView(question, theme, keys, (choice) => picked.push(choice), () => {});
  const press = (...inputs: string[]) => { for (const input of inputs) view.handleInput!(input); };
  press("up", "enter", "down", "enter", "down", "down", "enter", "esc");
  assert.deepEqual(picked, ["Deny this time", "Allow", "Deny for this session", undefined]);
});

test("in the terminal the question is Pi's custom component, closed by the signal; an RPC client gets the plain dialog", async () => {
  let blocked: unknown;
  const custom = (factory: Function, options: { blocked: unknown }) => new Promise((resolve) => { blocked = options.blocked; factory({ requestRender: () => {} }, theme, keys, resolve); });
  const abort = new AbortController();
  const asked = askPerson({ mode: "tui", ui: { custom } as never }, question, abort.signal);
  abort.abort();
  assert.equal(await asked, undefined);
  assert.deepEqual(blocked, { kind: "permission", message: question.title });
  assert.equal(await askPerson({ mode: "tui", ui: {} as never }, question, abort.signal), undefined, "an aborted signal opens nothing");
  const select = async (title: string, options: string[]) => { assert.ok(title.endsWith(question.command)); return options[1]; };
  assert.equal(await askPerson({ mode: "rpc", ui: { select } as never }, question, new AbortController().signal), "Allow");
});
