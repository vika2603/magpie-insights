// magpie's own help, read as the forms it lists, so that the one a question is about can be shown without the rest: a
// command's help covers all of its forms and can take more than 200 lines.

/** A form in a help text: its first line, which starts with `magpie`, and the lines that explain it. */
interface HelpForm {
  first: string;
  text: string;
}

const START = /^\s*(?:usage:\s+)?magpie(?:\s|$)/;

function formsIn(help: string): HelpForm[] {
  const forms: string[][] = [];
  for (const line of help.split("\n")) {
    if (START.test(line)) forms.push([line]);
    else if (line.trim()) forms.at(-1)?.push(line);
  }
  return forms.map((lines) => ({ first: lines[0], text: lines.join("\n") }));
}

/** The form as it is typed, without what it does, which two or more spaces set apart. */
const typed = (first: string): string => first.replace(/^\s*(usage:\s+)?/, "").split(/ {2,}/)[0];

/** The forms of a command's help that name every one of `words`, or an empty text when none does. */
export function helpOn(help: string, words: readonly string[]): string {
  const names = words.map((w) => new RegExp(`(^|[\\s|[(])${w.replace(/[^\w-]/g, "\\$&")}($|[\\s|\\])])`));
  return formsIn(help)
    .filter((f) => names.every((name) => name.test(typed(f.first))))
    .map((f) => f.text)
    .join("\n");
}

/** A help text without the columns it is laid out in, which only cost the model characters. */
export const unpadded = (help: string): string => help.replace(/^ {4,}/gm, "    ").replace(/(\S) {2,}/g, "$1  ");

/** Every form of a help text on its first line alone. */
export const helpIndex = (help: string): string =>
  formsIn(help)
    .map((f) => f.first)
    .join("\n");
