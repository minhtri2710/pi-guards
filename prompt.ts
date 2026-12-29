import { DynamicBorder, type ExtensionContext, type KeybindingsManager, keyHint, keyText, rawKeyHint, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** One approval question. `title` names who asks and why, `command` is what would run, `advice` what the models said of it; all without control characters. `window` opens it over the whole window, however short it is; `cancel` says what Esc does when that is not to deny; `settle` is for one that opens as a screen closes. */
export type Question = { title: string; command: string; advice: readonly string[]; options: readonly string[]; window?: true; cancel?: string; settle?: boolean };
/** Ends the label of an answer that holds for a program with any arguments; shown dim. */
export const ANY_ARGUMENTS = ", any arguments";

/** The rows Pi may need around a question in its editor's place: a widget (10 lines and its frame), the status, the footer and a line of the transcript. */
const AROUND = 18;
/** A question that opens as a screen closes takes no key until this long passed without one: the keys still coming were typed for the screen. */
export const QUIET_MS = 500;
/** `input` without the keys that came before that pause; false for those. */
export const afterQuiet = (input: (data: string) => void) => {
  let typed = Date.now();
  return (data: string) => {
    if (Date.now() - typed < QUIET_MS) { typed = Date.now(); return false; }
    typed = -Infinity;
    input(data);
    return true;
  };
};
/** The fewest rows of a text worth paging through. */
const MIN_PAGE = 3;
/** The fewest columns: the arrow before an answer and one wide character. In fewer a line would be cut, or be wider than the terminal, where Pi would stop. */
const MIN_WIDTH = 5;

/**
 * The question as Pi's dialogs look, with the command set apart. The command is never cut: it is what the person allows.
 * One that needs more than the `room` rows is read page by page, and until its end was on screen only the first option, the safe one, can be picked.
 */
export function questionView(question: Question, theme: Theme, keys: KeybindingsManager, done: (choice: string | undefined) => void, expand: () => void, room: () => number): Component {
  const { title, command, advice, options, cancel = "deny" } = question;
  const border = new DynamicBorder((text) => theme.fg("warning", text));
  // `read` counts the lines shown so far at `wide` columns; `page` is 0 while all fits, and `drawn` keeps two quick keys from skipping a page.
  let selected = 0, top = 0, read = 0, wide = 0, page = 0, whole = false, drawn = false;
  /** `text` wrapped behind `first`, its later lines behind `rest`, both `indent` columns wide. */
  const block = (text: string, width: number, indent: number, first: string, rest = first) =>
    text.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - indent - 1))).map((line, index) => (index ? rest : first) + line);
  return {
    // Fullscreen Pi scrolls the transcript with the page keys otherwise.
    get capturesViewportInput() { return page > 0; },
    render: (width) => {
      const head = [...border.render(width), ...block(theme.fg("warning", theme.bold(title)), width, 3, ` ${theme.fg("warning", "▲")} `, "   "), ""];
      const body = [...block(command, width, 3, ` ${theme.fg("warning", "┃")} `), ...(advice.length ? ["", ...advice.flatMap((line) => block(theme.fg("muted", line), width, 1, " "))] : [])];
      const answers = (open: boolean) => options.flatMap((option, index) => {
        const label = option.endsWith(ANY_ARGUMENTS) ? option.slice(0, -ANY_ARGUMENTS.length) : option, color = index === selected ? "accent" : open || !index ? "text" : "dim";
        const text = theme.fg(color, label) + (label === option ? "" : theme.fg("dim", ANY_ARGUMENTS));
        return block(text, width, 3, index === selected ? ` ${theme.fg("accent", "→")} ` : "   ", "   ");
      });
      const foot = ["", ...block(`${rawKeyHint("↑↓", "navigate")}  ${keyHint("tui.select.confirm", "select")}  ${keyHint("tui.select.cancel", cancel)}`, width, 1, " "), ...border.render(width)];
      if (width !== wide) { wide = width; top = read = 0; }
      const rows = width < MIN_WIDTH ? 0 : room(), around = head.length + 1 + answers(true).length + foot.length;
      if (around + body.length <= rows) { page = 0; whole = true; return [...head, ...body, "", ...answers(true), ...foot]; }
      const note = (text: string) => block(theme.fg("warning", text), width, 1, " ");
      const where = (from: number, to: number) => note(`Lines ${from}-${to} of ${body.length}. ${keyText("tui.select.pageDown")} and ${keyText("tui.select.pageUp")} turn the page; the other answers open at the end.`);
      page = rows - around - 1 - where(body.length, body.length).length;
      if (page < MIN_PAGE) {
        page = selected = 0;
        whole = false;
        return [...head.slice(0, 1), ...note("This window is too small to show the whole question. Make it larger to answer it."), ...block(options[0], width, 3, ` ${theme.fg("accent", "→")} `, "   "), ...foot.slice(1)].map((line) => truncateToWidth(line, width));
      }
      top = Math.max(0, Math.min(top, body.length - page));
      if (top <= read) read = Math.max(read, top + page);
      whole = read >= body.length;
      if (!whole) selected = 0;
      drawn = true;
      const shown = body.slice(top, top + page);
      return [...head, ...shown, "", ...where(top + 1, top + shown.length), "", ...answers(whole), ...foot];
    },
    handleInput: (data) => {
      if (keys.matches(data, "app.tools.expand")) expand();
      else if (keys.matches(data, "tui.select.pageDown")) { if (drawn) top += page; drawn = false; }
      else if (keys.matches(data, "tui.select.pageUp")) top = Math.max(0, top - page);
      else if (keys.matches(data, "tui.select.up") || data === "k") selected = Math.max(0, selected - 1);
      else if (keys.matches(data, "tui.select.down") || data === "j") selected = Math.min(whole ? options.length - 1 : 0, selected + 1);
      else if (keys.matches(data, "tui.select.confirm") || data === "\n") done(options[selected]);
      else if (keys.matches(data, "tui.select.cancel")) done(undefined);
    },
    invalidate: () => border.invalidate(),
  };
}

/** The option the person picks; undefined on Esc or when `signal` aborts, which also closes the question. */
export async function askPerson({ ui, mode }: Pick<ExtensionContext, "ui" | "mode">, question: Question, signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  // Pi draws a custom component only in its terminal UI; an RPC client gets the plain dialog.
  if (mode !== "tui") return ui.select([question.title, ...question.advice, question.command].join("\n"), [...question.options], { blockedKind: "permission", signal });
  // In the editor's place Pi cuts what does not fit and does not say so. There a question may need the rows around it, so a longer one goes over the transcript, where every row is its own.
  const { columns = 80, rows = 24 } = process.stdout, nothing = () => {};
  const overlay = question.window || questionView(question, ui.theme, undefined as never, nothing, nothing, () => Infinity).render(columns).length > rows - AROUND;
  let close = nothing;
  try {
    return await ui.custom<string | undefined>((tui, theme, keys, done) => {
      close = () => done(undefined);
      signal.addEventListener("abort", close, { once: true });
      if (signal.aborted) close();
      const view = questionView(question, theme, keys, done, () => ui.setToolsExpanded(!ui.getToolsExpanded()), () => tui.terminal.rows - (overlay ? 0 : AROUND)), handle = view.handleInput!, input = (data: string) => { handle(data); tui.requestRender(); };
      view.handleInput = question.settle ? afterQuiet(input) : input;
      return view;
    }, { blocked: { kind: "permission", message: question.title }, ...(overlay ? { overlay, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-center" } } : {}) });
  } finally { signal.removeEventListener("abort", close); }
}
