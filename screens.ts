/** The screens of /guards and /permissions, in the place of Pi's editor. Every text they are given is one line without control characters. */
import { DynamicBorder, getSelectListTheme, getSettingsListTheme, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, Input, matchesKey, type SettingItem, SettingsList, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { ModelPicker } from "@minhtri2710/pi-durable-shared/model-picker";

/** What Pi hands a custom component, and the line that says a question waits behind the screen. */
export type Stage = { theme: Theme; keys: KeybindingsManager; rows: () => number; redraw: () => void; waiting: () => string | undefined };
/** `capturesViewportInput`: fullscreen Pi scrolls the transcript with the page keys otherwise. */
type Screen = Component & Focusable & { readonly capturesViewportInput?: boolean };

const wrapped = (text: string, width: number, indent = 2) => wrapTextWithAnsi(text, Math.max(1, width - indent)).map((line) => " ".repeat(indent) + line);
const frame = ({ theme, waiting }: Stage, title: string, body: readonly string[], width: number) => {
  const [line] = new DynamicBorder((text) => theme.fg("border", text)).render(width), wait = waiting();
  // Above the rest: in a small window Pi cuts the last lines.
  return [line, truncateToWidth(title, width), ...(wait ? wrapped(theme.fg("warning", wait), width) : []), "", ...body, line];
};

/** One line to type in. `submit` says why the text is refused, which leaves it there to correct, or takes it. */
class Field implements Screen {
  private readonly input = new Input();
  private problem: string | undefined;
  private busy = false;
  private readonly stage: Stage;
  private readonly about: string;
  constructor(stage: Stage, about: string, value: string, submit: (text: string) => Promise<string | undefined>, close: () => void) {
    this.stage = stage;
    this.about = about;
    this.input.setValue(value);
    this.input.onEscape = close;
    this.input.onSubmit = (text) => {
      this.busy = true;
      void submit(text).then((problem) => { this.problem = problem; this.busy = false; stage.redraw(); });
    };
  }
  get focused() { return this.input.focused; }
  set focused(value: boolean) { this.input.focused = value; }
  handleInput(data: string) { if (!this.busy) this.input.handleInput(data); }
  invalidate() {}
  render(width: number) {
    const { theme } = this.stage;
    return [...wrapped(theme.fg("muted", this.about), width), "", ...this.input.render(width), ...(this.problem ? ["", ...wrapped(theme.fg("error", this.problem), width)] : []), "", ...wrapped(theme.fg("dim", "enter save · esc back"), width)];
  }
}

export type Setting = { id: string; label: string; about: string; value: string } & (
  | { kind: "switch" }
  | { kind: "model"; models: readonly string[] }
  | { kind: "text"; check: (text: string) => string | undefined });

/** One row per setting. `change` saves a choice and returns every value as it then is. */
export function settingsScreen(stage: Stage, settings: readonly Setting[], change: (id: string, value: string) => Promise<Readonly<Record<string, string>>>, done: () => void): Screen {
  // pi-tui's SettingsList does not forward focus to its submenu, so the open one is kept here to pass it on.
  let opened: Screen | undefined, focused = false;
  const open = (screen: Screen) => { screen.focused = focused; return opened = screen; };
  const items = settings.map((setting): SettingItem => {
    const { id, label, about, value } = setting, item = { id, label, description: about, currentValue: value };
    if (setting.kind === "switch") return { ...item, values: ["on", "off"] };
    return { ...item, submenu: (current, close) => {
      const leave = (chosen?: string) => { opened = undefined; close(chosen); };
      if (setting.kind === "text") return open(new Field(stage, about, current, async (text) => { const problem = setting.check(text); if (!problem) leave(text.trim()); return problem; }, () => leave()));
      // The current one is in the list also when it is not available, and under the cursor: a stray Enter changes nothing.
      const picker = new ModelPicker([...new Set([current, "off", ...setting.models])], getSelectListTheme(), leave, current, stage.keys);
      return open({
        get focused() { return picker.focused; },
        set focused(value: boolean) { picker.focused = value; },
        handleInput: (data) => picker.handleInput(data),
        invalidate: () => picker.invalidate(),
        render: (width) => [...wrapped(stage.theme.fg("muted", about), width), "", ...picker.render(width), "", ...wrapped(stage.theme.fg("dim", "type to search · enter choose · esc back"), width)],
      });
    } };
  });
  const list = new SettingsList(items, items.length, getSettingsListTheme(), (id, value) => {
    void change(id, value).then((values) => { for (const item of items) list.updateValue(item.id, values[item.id]); stage.redraw(); });
  }, done);
  // Not the first row, a switch: there a stray Enter would turn the guards off. Here it only opens the list on the current model.
  list.selectItem("judge");
  return {
    capturesViewportInput: true,
    get focused() { return focused; },
    set focused(value: boolean) { focused = value; if (opened) opened.focused = value; },
    handleInput: (data) => list.handleInput(data),
    invalidate: () => list.invalidate(),
    render: (width) => frame(stage, "Guards", list.render(width), width),
  };
}

/** A rule, or an action on the list, `from` where it comes; `pick` is what Enter does. */
export type Row = { text: string; from?: string; about: string; warn?: boolean; pick: () => Promise<void> };
export type RuleList = { name: string; about: string; rows: readonly Row[] };
export type Rulebook = { lists: readonly RuleList[]; notes: readonly string[] };
const ADD = "+ Add a rule";

/** The lists of rules, one at a time. `read` gives them anew after each change; `add` saves a text as a rule of the list `at`, or says why not. */
export class RulesScreen implements Screen {
  readonly capturesViewportInput = true;
  private book: Rulebook;
  private list = 0;
  private at = 0;
  private field: Field | undefined;
  private focus = false;
  private readonly stage: Stage;
  private readonly read: () => Rulebook;
  private readonly add: (at: number, text: string) => Promise<string | undefined>;
  private readonly done: () => void;
  constructor(stage: Stage, read: () => Rulebook, add: (at: number, text: string) => Promise<string | undefined>, done: () => void) {
    this.stage = stage;
    this.read = read;
    this.add = add;
    this.done = done;
    this.book = read();
  }
  get focused() { return this.focus; }
  set focused(value: boolean) { this.focus = value; if (this.field) this.field.focused = value; }
  private height = 1;
  private move(by: number) { this.at = Math.max(0, Math.min(this.book.lists[this.list].rows.length, this.at + by)); }
  private refresh() { this.book = this.read(); this.move(0); this.stage.redraw(); }
  private type() {
    const { name, about } = this.book.lists[this.list], close = () => { this.field = undefined; };
    this.field = new Field(this.stage, name + ": " + about + " Such as Bash(git push *), Edit(~/notes/**), Read(~/.ssh/**) or mcp__server__*", "", async (text) => {
      const before = new Set(this.book.lists[this.list].rows.map((row) => row.text)), problem = await this.add(this.list, text);
      if (problem) return problem;
      close();
      this.refresh();
      this.at = this.book.lists[this.list].rows.findIndex((row) => !before.has(row.text)) + 1;
      return undefined;
    }, close);
    this.field.focused = this.focus;
  }
  handleInput(data: string) {
    if (this.field) { this.field.handleInput(data); return; }
    const { keys } = this.stage, { lists } = this.book, turn = (by: number) => { this.list = (this.list + by + lists.length) % lists.length; this.at = 0; };
    if (keys.matches(data, "tui.select.cancel")) this.done();
    else if (keys.matches(data, "tui.select.up")) this.move(-1);
    else if (keys.matches(data, "tui.select.down")) this.move(1);
    else if (keys.matches(data, "tui.select.pageUp")) this.move(-this.height);
    else if (keys.matches(data, "tui.select.pageDown")) this.move(this.height);
    else if (matchesKey(data, "right") || matchesKey(data, "tab")) turn(1);
    else if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) turn(-1);
    else if (keys.matches(data, "tui.select.confirm")) {
      if (!this.at) this.type();
      else void lists[this.list].rows[this.at - 1].pick().then(() => this.refresh());
    }
  }
  invalidate() {}
  render(width: number) {
    const { theme } = this.stage, { lists, notes } = this.book, { about, rows } = lists[this.list];
    const tabs = lists.map(({ name, rows }, index) => { const text = name + " (" + rows.filter((row) => row.from).length + ")"; return index === this.list ? theme.fg("accent", theme.bold(text)) : theme.fg("muted", text); }).join("   ");
    if (this.field) return frame(this.stage, "Permissions", ["  " + tabs, "", ...this.field.render(width)], width);
    const all: { text: string; from?: string; about: string; warn?: boolean }[] = [{ text: ADD, about }, ...rows];
    const below = ["", ...wrapped(theme.fg(all[this.at].warn ? "warning" : "dim", all[this.at].about), width),
      ...notes.flatMap((note) => wrapped(theme.fg("warning", note), width)),
      "", ...wrapped(theme.fg("dim", "←→ list · ↑↓ move · enter " + (this.at ? "open or remove" : "add") + " · esc close"), width)];
    // The rest is the frame, the names of the lists, the count, a waiting question, and Pi's own lines around the screen.
    const height = this.height = Math.max(3, Math.min(15, this.stage.rows() - below.length - 13));
    const top = Math.max(0, Math.min(this.at - Math.floor(height / 2), all.length - height)), shown = all.slice(top, top + height);
    const side = Math.max(0, ...rows.map((row) => visibleWidth(row.from ?? ""))), room = Math.max(1, Math.min(width - side - 5, Math.max(...all.filter((row) => row.from).map((row) => visibleWidth(row.text)), 0)));
    const lines = shown.map(({ text, from, warn }, index) => {
      const here = top + index === this.at, cut = truncateToWidth(text, from ? room : Math.max(1, width - 3), "…");
      return (here ? theme.fg("accent", "→ ") : "  ") + theme.fg(here ? "accent" : "text", cut) + (from ? " ".repeat(Math.max(0, room - visibleWidth(cut)) + 2) + theme.fg(warn ? "warning" : "muted", from) : "");
    });
    return frame(this.stage, "Permissions", [
      "  " + tabs, "",
      ...lines.map((line) => truncateToWidth(line, width)),
      ...(all.length > height ? [theme.fg("dim", "  (" + (this.at + 1) + "/" + all.length + ")")] : []),
      ...below,
    ], width);
  }
}
