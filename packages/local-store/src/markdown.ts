/**
 * A note as Markdown, for "Xuất ra .md": from the editor's content as ProseMirror JSON
 * (`yXmlFragmentToProsemirrorJSON` of the note's "default" fragment). Readable in Notepad and
 * read back the same by Markdown apps: text that would read as Markdown is escaped with a
 * backslash, and nothing else is changed. What it does not know (underline, an unknown node)
 * keeps its text.
 */

export interface PMMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface PMNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PMNode[];
  text?: string;
  marks?: PMMark[];
}

/** Marks written as delimiters, outermost first; `code` is written around each piece. */
const STACKED = ["link", "bold", "italic", "strike"] as const;
type Stacked = { type: (typeof STACKED)[number]; href: string };

function escapeInline(s: string): string {
  return s
    .replace(/[\\*_`[\]~]/g, "\\$&")
    .replace(/<(?=[A-Za-z/!?])/g, "\\<")
    .replace(/&(?=#?[A-Za-z0-9]+;)/g, "\\&");
}

/** What would start a heading, list, quote or rule at the start of a line. */
function escapeLineStart(line: string): string {
  return line
    .replace(/^([ \t]*)(#{1,6})(?=[ \t]|$)/, "$1\\$2")
    .replace(/^([ \t]*)>/, "$1\\>")
    .replace(/^([ \t]*)([-+])(?=[ \t-]|$)/, "$1\\$2")
    .replace(/^([ \t]*)(\d{1,9})([.)])(?=[ \t]|$)/, "$1$2\\$3")
    .replace(/^([ \t]*)(=+[ \t]*)$/, "$1\\$2");
}

function linkTarget(href: string): string {
  if (!/[\s()<>]/.test(href)) return href;
  return `<${href.replace(/</g, "%3C").replace(/>/g, "%3E")}>`;
}

function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(longest + 1);
  return fence.length > 1 ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function stackedOf(node: PMNode): { marks: Stacked[]; code: boolean } {
  const marks: Stacked[] = [];
  let code = false;
  for (const type of STACKED) {
    const m = node.marks?.find((x) => x.type === type);
    if (m) marks.push({ type, href: type === "link" && typeof m.attrs?.href === "string" ? m.attrs.href : "" });
  }
  if (node.marks?.some((x) => x.type === "code")) code = true;
  return { marks, code };
}

const OPEN: Record<Stacked["type"], string> = { link: "[", bold: "**", italic: "*", strike: "~~" };

function close(m: Stacked): string {
  return m.type === "link" ? `](${linkTarget(m.href)})` : OPEN[m.type];
}

function same(a: Stacked, b: Stacked): boolean {
  return a.type === b.type && a.href === b.href;
}

/** The text of a block's inline content, marks merged across pieces, spaces kept outside them. */
function inline(nodes: readonly PMNode[]): string {
  let out = "";
  const stack: Stacked[] = [];
  /** Spaces at the end of the last piece: written once it is known whether marks close first. */
  let pending = "";
  const closeTo = (k: number) => {
    while (stack.length > k) out += close(stack.pop()!);
  };
  for (const n of nodes) {
    if (n.type === "hardBreak") {
      closeTo(0);
      pending = "";
      out += "  \n";
      continue;
    }
    if (n.type !== "text" || typeof n.text !== "string") {
      if (n.content) {
        closeTo(0);
        out += pending + inline(n.content);
        pending = "";
      }
      continue;
    }
    const [, lead = "", core = "", trail = ""] = /^(\s*)([\s\S]*?)(\s*)$/.exec(n.text) ?? [];
    if (core === "") {
      pending += n.text;
      continue;
    }
    const { marks, code } = stackedOf(n);
    let k = 0;
    while (k < stack.length && k < marks.length && same(stack[k]!, marks[k]!)) k++;
    closeTo(k);
    out += pending + lead;
    for (const m of marks.slice(k)) {
      out += OPEN[m.type];
      stack.push(m);
    }
    out += code ? codeSpan(core) : escapeInline(core);
    pending = trail;
  }
  closeTo(0);
  return out;
}

function textOf(n: PMNode): string {
  if (typeof n.text === "string") return n.text;
  return (n.content ?? []).map(textOf).join("");
}

function headingLevel(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(6, Math.floor(n));
}

const LISTS = new Set(["bulletList", "orderedList", "taskList"]);

/** Lines after the first get `pad` in front (blank lines stay empty). */
function indent(text: string, pad: string): string {
  return text
    .split("\n")
    .map((l, i) => (i === 0 || l === "" ? l : pad + l))
    .join("\n");
}

function list(n: PMNode): string {
  const start = n.attrs?.start;
  let number = Number.isInteger(start) && (start as number) >= 0 ? (start as number) : 1;
  const items: string[] = [];
  for (const item of n.content ?? []) {
    let marker: string;
    if (n.type === "orderedList") marker = `${number++}. `;
    else if (n.type === "taskList" || item.type === "taskItem") {
      const c = item.attrs?.checked;
      marker = c === true || c === "true" ? "- [x] " : "- [ ] ";
    } else marker = "- ";
    const pad = " ".repeat(n.type === "orderedList" ? marker.length : 2);
    // Text then a nested list: no blank line between. Two paragraphs: a blank line.
    let body = "";
    let prevList = true;
    for (const child of item.content ?? []) {
      for (const b of blocksOf(child)) {
        const isList = LISTS.has(child.type);
        if (body) body += isList || prevList ? "\n" : "\n\n";
        body += b;
        prevList = isList;
      }
    }
    items.push(`${marker}${indent(body, pad)}`.trimEnd());
  }
  return items.join("\n");
}

/** The blocks a node is written as; none if it has no text. */
function blocksOf(n: PMNode): string[] {
  switch (n.type) {
    case "paragraph": {
      const text = inline(n.content ?? []);
      return text.trim() === "" ? [] : [text.split("\n").map(escapeLineStart).join("\n")];
    }
    case "heading": {
      // A heading is one line: a line break in it is written as a space.
      const text = inline((n.content ?? []).map((c) => (c.type === "hardBreak" ? { type: "text", text: " " } : c)));
      if (text.trim() === "") return [];
      // A last run of # after a space (or alone) would read as the heading's closing mark.
      const kept = text.replace(/(^|[ \t])(#+)$/, "$1\\$2");
      return [`${"#".repeat(headingLevel(n.attrs?.level))} ${kept}`];
    }
    case "bulletList":
    case "orderedList":
    case "taskList":
      return (n.content ?? []).length ? [list(n)] : [];
    case "blockquote": {
      const inner = blocks(n.content ?? []);
      return inner ? [inner.split("\n").map((l) => (l === "" ? ">" : `> ${l}`)).join("\n")] : [];
    }
    case "codeBlock": {
      const text = textOf(n);
      const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length));
      const fence = "`".repeat(Math.max(3, longest + 1));
      const lang = typeof n.attrs?.language === "string" ? n.attrs.language : "";
      return [`${fence}${lang}\n${text ? `${text}\n` : ""}${fence}`];
    }
    case "horizontalRule":
      return ["---"];
    case "text":
    case "hardBreak":
      return blocksOf({ type: "paragraph", content: [n] });
    default:
      return (n.content ?? []).flatMap(blocksOf);
  }
}

function blocks(nodes: readonly PMNode[]): string {
  return nodes.flatMap(blocksOf).join("\n\n");
}

/** The note as Markdown, ending in a newline; "" if it has no text. */
export function toMarkdown(doc: PMNode): string {
  const out = blocks(doc.content ?? []);
  return out ? `${out}\n` : "";
}
