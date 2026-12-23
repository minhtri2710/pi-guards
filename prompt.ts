import { DynamicBorder, type ExtensionContext, type KeybindingsManager, keyHint, rawKeyHint, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** One approval question. `title` names who asks and why, `command` is what would run, `advice` what the models said of it; all without control characters. */
export type Question = { title: string; command: string; advice: readonly string[]; options: readonly string[] };
const ANY_ARGUMENTS = ", whatever the arguments";

/** The question as Pi's dialogs look, with the command set apart. The command is never cut: it is what the person allows. */
export function questionView(question: Question, theme: Theme, keys: KeybindingsManager, done: (choice: string | undefined) => void, expand: () => void): Component {
  const { title, command, advice, options } = question;
  const border = new DynamicBorder((text) => theme.fg("warning", text));
  let selected = 0;
  /** `text` wrapped behind `first`, its later lines behind `rest`, both `indent` columns wide. */
  const block = (text: string, width: number, indent: number, first: string, rest = first) =>
    text.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - indent - 1))).map((line, index) => (index ? rest : first) + line);
  return {
    render: (width) => [
      ...border.render(width),
      ...block(theme.fg("warning", theme.bold(title)), width, 3, ` ${theme.fg("warning", "▲")} `, "   "),
      "",
      ...block(command, width, 3, ` ${theme.fg("warning", "┃")} `),
      "",
      ...(advice.length ? [...advice.flatMap((line) => block(theme.fg("muted", line), width, 1, " ")), ""] : []),
      ...options.flatMap((option, index) => {
        const label = option.endsWith(ANY_ARGUMENTS) ? option.slice(0, -ANY_ARGUMENTS.length) : option, color = index === selected ? "accent" : "text";
        const text = theme.fg(color, label) + (label === option ? "" : theme.fg("dim", ANY_ARGUMENTS));
        return block(text, width, 3, index === selected ? ` ${theme.fg("accent", "→")} ` : "   ", "   ");
      }),
      "",
      ...block(`${rawKeyHint("↑↓", "navigate")}  ${keyHint("tui.select.confirm", "select")}  ${keyHint("tui.select.cancel", "deny")}`, width, 1, " "),
      ...border.render(width),
    ],
    handleInput: (data) => {
      if (keys.matches(data, "app.tools.expand")) expand();
      else if (keys.matches(data, "tui.select.up") || data === "k") selected = Math.max(0, selected - 1);
      else if (keys.matches(data, "tui.select.down") || data === "j") selected = Math.min(options.length - 1, selected + 1);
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
  let close = () => {};
  try {
    return await ui.custom<string | undefined>((tui, theme, keys, done) => {
      close = () => done(undefined);
      signal.addEventListener("abort", close, { once: true });
      if (signal.aborted) close();
      const view = questionView(question, theme, keys, done, () => ui.setToolsExpanded(!ui.getToolsExpanded()));
      return { ...view, handleInput: (data: string) => { view.handleInput!(data); tui.requestRender(); } };
    }, { blocked: { kind: "permission", message: question.title } });
  } finally { signal.removeEventListener("abort", close); }
}
