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
  // Above the rest: in a small window Pi cuts the last lines. No line is wider than the terminal, where Pi would stop.
  return [line, title, ...(wait ? wrapped(theme.fg("warning", wait), width) : []), "", ...body, line].map((row) => truncateToWidth(row, width));
};

/** One line to type in. `submit` says why the text is refused, which leaves it there to correct, or takes it; `close` is Esc, with the text as it is then. `below` tells of the text as it is typed. */
class Field implements Screen {
  private readonly input = new Input();
  private problem: string | undefined;
  private busy = false;
  private readonly stage: Stage;
  private readonly about: string;
  private readonly below: (text: string) => readonly string[];
  constructor(stage: Stage, about: string, value: string, submit: (text: string) => Promise<string | undefined>, close: (text: string) => void, below: (text: string) => readonly string[] = () => []) {
    this.stage = stage;
    this.about = about;
    this.below = below;
    this.input.setValue(value);
    this.input.onEscape = () => close(this.input.getValue());
    this.input.onSubmit = (text) => {
      this.busy = true;
      void submit(text).then((problem) => { this.problem = problem; this.busy = false; stage.redraw(); });
    };
  }
  get focused() { return this.input.focused; }
  set focused(value: boolean) { this.input.focused = value; }
  handleInput(data: string) {
    if (this.busy) return;
    const before = this.input.getValue();
    this.input.handleInput(data);
    if (this.input.getValue() !== before) this.problem = undefined;
  }
  invalidate() {}
  render(width: number) {
    const { theme } = this.stage, below = this.problem ? [] : this.below(this.input.getValue());
    return [...wrapped(theme.fg("muted", this.about), width), "", ...this.input.render(width), ...(below.length ? ["", ...below.flatMap((line) => wrapped(line, width))] : []), ...(this.problem ? ["", ...wrapped(theme.fg("error", this.problem), width)] : []), "", ...wrapped(theme.fg("dim", "enter save · esc back"), width)];
  }
}

export type Setting = { id: string; label: string; about: string; value: string } & (
  | { kind: "switch" }
  | { kind: "model"; models: readonly string[] }
  | { kind: "text"; check: (text: string) => string | undefined }
  | { kind: "rules"; open: (done: () => void) => RulesScreen; now: () => string });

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
      // Inside this screen, so that no question can open between the two.
      if (setting.kind === "rules") return open(setting.open(() => { leave(); list.updateValue(id, setting.now()); }));
      if (setting.kind === "text") return open(new Field(stage, about, current, async (text) => { const problem = setting.check(text); if (!problem) leave(text.trim()); return problem; }, () => leave()));
      // The current one is in the list also when it is not available, and under the cursor: a stray Enter changes nothing.
      const picker = new ModelPicker([...new Set([current, "off", ...setting.models])], getSelectListTheme(), leave, current, stage.keys);
      return open({
        get focused() { return picker.focused; },
        set focused(value: boolean) { picker.focused = value; },
        handleInput: (data) => picker.handleInput(data),
        invalidate: () => picker.invalidate(),
        // The keys stand above the list, whose 12 rows would push them out of a window of 24.
        render: (width) => [...wrapped(stage.theme.fg("dim", label + ": type to search · enter choose · esc back"), width), ...picker.render(width)],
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
    render: (width) => opened instanceof RulesScreen ? opened.render(width) : frame(stage, "Guards", list.render(width), width),
  };
}

/** A rule, or an action on the list; `from` is where a rule comes from, and `kind` is absent for one that cannot be read. `pick` is what Enter does. */
export type Row = { key?: string; kind?: string; text: string; from?: string; about: string; warn?: boolean; pick: () => Promise<void> };
export type RuleList = { name: string; color: "error" | "warning" | "success"; about: string; rows: readonly Row[] };
export type Rulebook = { lists: readonly RuleList[]; notes: readonly string[] };
/** What the steps of adding a rule show and do. `preview` tells what a text would save, and `save` saves it, or says why not. */
export type Adding = {
  actions: readonly Choice[]; kinds: readonly (Choice & { question: string })[];
  about: (action: number, kind: number) => string; preview: (action: number, kind: number, text: string) => readonly string[];
  save: (action: number, kind: number, text: string) => Promise<{ refused: string } | Omit<Added, "list">>;
};
type Choice = { label: string; hint: string };
/** A saved rule: the list it is in, its row there and its text. */
export type Added = { list: number; key: string; text: string };
const ADD = "+ Add a rule", KIND_WIDTH = 9;
/** A rule as the list shows it: its kind and its content. */
export const labelOf = ({ kind = "", text }: Row) => kind.padEnd(KIND_WIDTH) + text;

/** Adds a rule in three steps: what should happen, for what kind of call, and for which. Esc goes back one step and keeps what was typed. With a `kind` it starts at the third. */
export class AddRule implements Screen {
  private step = 0;
  private readonly at: [number, number];
  private text = "";
  private field: Field | undefined;
  private focus = false;
  private readonly stage: Stage;
  private readonly adding: Adding;
  private readonly done: (added?: Added) => void;
  constructor(stage: Stage, adding: Adding, start: { action: number; kind?: number; text?: string }, done: (added?: Added) => void) {
    this.stage = stage;
    this.adding = adding;
    this.at = [start.action, start.kind ?? 0];
    this.text = start.text ?? "";
    this.done = done;
    if (start.kind !== undefined) { this.step = 1; this.type(); }
  }
  get focused() { return this.focus; }
  set focused(value: boolean) { this.focus = value; if (this.field) this.field.focused = value; }
  private get choices(): readonly Choice[] { return this.step ? this.adding.kinds : this.adding.actions; }
  private type() {
    const [action, kind] = this.at, { stage, adding } = this;
    this.field = new Field(stage, adding.about(action, kind), this.text, async (text) => {
      const saved = await adding.save(action, kind, text);
      if ("refused" in saved) return saved.refused;
      this.done({ list: action, ...saved });
      return undefined;
    }, (text) => { this.text = text; this.field = undefined; }, (text) => adding.preview(action, kind, text));
    this.field.focused = this.focus;
  }
  handleInput(data: string) {
    if (this.field) { this.field.handleInput(data); return; }
    const { keys } = this.stage, { step } = this;
    if (keys.matches(data, "tui.select.cancel")) { if (step) this.step = 0; else this.done(); }
    else if (keys.matches(data, "tui.select.up")) this.at[step] = Math.max(0, this.at[step] - 1);
    else if (keys.matches(data, "tui.select.down")) this.at[step] = Math.min(this.choices.length - 1, this.at[step] + 1);
    else if (keys.matches(data, "tui.select.confirm")) { if (step) this.type(); else this.step = 1; }
  }
  invalidate() {}
  render(width: number) {
    const { theme } = this.stage, head = (step: number, question: string) => ["  " + theme.fg("muted", "Step " + step + " of 3") + "  " + theme.bold(question), ""];
    if (this.field) return frame(this.stage, "Add a rule", [...head(3, this.adding.kinds[this.at[1]].question), ...this.field.render(width)], width);
    const { choices } = this, side = Math.max(...choices.map(({ label }) => label.length)) + 2;
    return frame(this.stage, "Add a rule", [
      ...head(this.step + 1, this.step ? "For what?" : "What should happen?"),
      ...choices.map(({ label, hint }, index) => (index === this.at[this.step] ? theme.fg("accent", "→ " + label) : "  " + label) + " ".repeat(side - label.length) + theme.fg("dim", hint)),
      "", ...wrapped(theme.fg("dim", "↑↓ move · enter choose · esc back"), width),
    ], width);
  }
}

/** The lists of rules, one at a time. `read` gives them anew after each change. */
export class RulesScreen implements Screen {
  readonly capturesViewportInput = true;
  private book: Rulebook;
  private list = 0;
  private at = 0;
  private height = 1;
  private adder: AddRule | undefined;
  private focus = false;
  private readonly stage: Stage;
  private readonly read: () => Rulebook;
  private readonly adding: Adding;
  private readonly done: () => void;
  constructor(stage: Stage, read: () => Rulebook, adding: Adding, done: () => void) {
    this.stage = stage;
    this.read = read;
    this.adding = adding;
    this.done = done;
    this.book = read();
  }
  get focused() { return this.focus; }
  set focused(value: boolean) { this.focus = value; if (this.adder) this.adder.focused = value; }
  private move(by: number) { this.at = Math.max(0, Math.min(this.book.lists[this.list].rows.length, this.at + by)); }
  private refresh() { this.book = this.read(); this.move(0); this.stage.redraw(); }
  private add() {
    this.adder = new AddRule(this.stage, this.adding, { action: this.list }, (added) => {
      this.adder = undefined;
      if (!added) return;
      this.list = added.list;
      this.refresh();
      this.at = this.book.lists[this.list].rows.findIndex((row) => row.key === added.key) + 1;
    });
    this.adder.focused = this.focus;
  }
  handleInput(data: string) {
    if (this.adder) { this.adder.handleInput(data); return; }
    const { keys } = this.stage, { lists } = this.book, turn = (by: number) => { this.list = (this.list + by + lists.length) % lists.length; this.at = 0; };
    if (keys.matches(data, "tui.select.cancel")) this.done();
    else if (keys.matches(data, "tui.select.up")) this.move(-1);
    else if (keys.matches(data, "tui.select.down")) this.move(1);
    else if (keys.matches(data, "tui.select.pageUp")) this.move(-this.height);
    else if (keys.matches(data, "tui.select.pageDown")) this.move(this.height);
    else if (matchesKey(data, "right") || matchesKey(data, "tab")) turn(1);
    else if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) turn(-1);
    else if (keys.matches(data, "tui.select.confirm")) {
      if (!this.at) this.add();
      else void lists[this.list].rows[this.at - 1].pick().then(() => this.refresh());
    }
  }
  invalidate() {}
  render(width: number) {
    if (this.adder) return this.adder.render(width);
    const { theme } = this.stage, { lists, notes } = this.book, { about, rows } = lists[this.list];
    // The brackets mark the open one, so that its colour is not the only sign.
    const tabs = lists.map(({ name, color, rows }, index) => { const text = name + " " + rows.filter((row) => row.from).length; return theme.fg(color, index === this.list ? theme.bold("[" + text + "]") : text); }).join("   ");
    const all: { left: string; from?: string; about: string; warn?: boolean }[] = [{ left: ADD, about }, ...rows.map((row) => ({ ...row, left: row.from ? labelOf(row) : row.text }))];
    const below = ["", ...wrapped(theme.fg(all[this.at].warn ? "warning" : "dim", all[this.at].about), width),
      ...notes.flatMap((note) => wrapped(theme.fg("warning", note), width)),
      "", ...wrapped(theme.fg("dim", "←→ switch · ↑↓ move · enter open · esc back"), width)];
    // The rest is the frame, the names of the lists, the count, a waiting question, and Pi's own lines around the screen.
    const height = this.height = Math.max(3, Math.min(15, this.stage.rows() - below.length - 13));
    const top = Math.max(0, Math.min(this.at - Math.floor(height / 2), all.length - height)), shown = all.slice(top, top + height);
    const side = Math.max(0, ...all.map((row) => visibleWidth(row.from ?? ""))), room = Math.max(1, Math.min(width - side - 5, Math.max(0, ...all.filter((row) => row.from).map((row) => visibleWidth(row.left)))));
    const lines = shown.map(({ left, from, warn }, index) => {
      const here = top + index === this.at, cut = truncateToWidth(left, from ? room : Math.max(1, width - 3), "…");
      return (here ? theme.fg("accent", "→ ") : "  ") + theme.fg(here ? "accent" : "text", cut) + (from ? " ".repeat(Math.max(0, room - visibleWidth(cut)) + 2) + theme.fg(warn ? "warning" : "muted", from) : "");
    });
    return frame(this.stage, "Permissions", [
      "  " + tabs, "",
      ...lines,
      ...(all.length > height ? [theme.fg("dim", "  (" + (this.at + 1) + "/" + all.length + ")")] : []),
      ...below,
    ], width);
  }
}
