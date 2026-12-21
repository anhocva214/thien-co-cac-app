import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { toMarkdown, type PMNode } from "../src/markdown.ts";

type Mark = { type: string; attrs?: Record<string, unknown> };
const t = (text: string, ...marks: (string | Mark)[]): PMNode => ({
  type: "text",
  text,
  ...(marks.length ? { marks: marks.map((m) => (typeof m === "string" ? { type: m } : m)) } : {}),
});
const p = (...content: PMNode[]): PMNode => ({ type: "paragraph", ...(content.length ? { content } : {}) });
const h = (level: unknown, ...content: PMNode[]): PMNode => ({ type: "heading", attrs: { level }, content });
const li = (...content: PMNode[]): PMNode => ({ type: "listItem", content });
const task = (checked: unknown, ...content: PMNode[]): PMNode => ({ type: "taskItem", attrs: { checked }, content });
const ul = (...content: PMNode[]): PMNode => ({ type: "bulletList", content });
const ol = (start: unknown, ...content: PMNode[]): PMNode => ({ type: "orderedList", attrs: { start }, content });
const tl = (...content: PMNode[]): PMNode => ({ type: "taskList", content });
const doc = (...content: PMNode[]): PMNode => ({ type: "doc", content });

describe("toMarkdown", () => {
  it("writes a title, text, a list and a checklist the way Notepad shows them", () => {
    const md = toMarkdown(
      doc(
        h(1, t("Đi chợ")),
        p(t("Mua rau")),
        ul(li(p(t("cà chua"))), li(p(t("hành")))),
        tl(task(false, p(t("trứng"))), task(true, p(t("sữa")))),
      ),
    );
    expect(md).toBe("# Đi chợ\n\nMua rau\n\n- cà chua\n- hành\n\n- [ ] trứng\n- [x] sữa\n");
  });

  it("keeps heading levels, and clamps a bad one", () => {
    expect(toMarkdown(doc(h(3, t("a")), h(9, t("b")), h("x", t("c"))))).toBe("### a\n\n###### b\n\n# c\n");
  });

  it("numbers an ordered list from its start", () => {
    expect(toMarkdown(doc(ol(3, li(p(t("a"))), li(p(t("b"))))))).toBe("3. a\n4. b\n");
    expect(toMarkdown(doc(ol(undefined, li(p(t("a"))))))).toBe("1. a\n");
  });

  it("indents nested lists under their item's text", () => {
    expect(toMarkdown(doc(ul(li(p(t("a")), ul(li(p(t("b"))))))))).toBe("- a\n  - b\n");
    expect(toMarkdown(doc(ol(1, li(p(t("a")), ul(li(p(t("b"))))))))).toBe("1. a\n   - b\n");
    expect(toMarkdown(doc(tl(task(false, p(t("a")), tl(task(true, p(t("b"))))))))).toBe("- [ ] a\n  - [x] b\n");
  });

  it("separates the paragraphs of one item with a blank line", () => {
    expect(toMarkdown(doc(ul(li(p(t("a")), p(t("b"))))))).toBe("- a\n\n  b\n");
  });

  it("writes bold, italic, strike, code and links", () => {
    const md = toMarkdown(
      doc(
        p(
          t("đậm", "bold"),
          t(" "),
          t("nghiêng", "italic"),
          t(" "),
          t("gạch", "strike"),
          t(" "),
          t("mã", "code"),
          t(" "),
          t("trang", { type: "link", attrs: { href: "https://example.com" } }),
        ),
      ),
    );
    expect(md).toBe("**đậm** *nghiêng* ~~gạch~~ `mã` [trang](https://example.com)\n");
  });

  it("merges marks that run across pieces of text", () => {
    expect(toMarkdown(doc(p(t("ab", "bold"), t("cd", "bold", "italic"))))).toBe("**ab*cd***\n");
    expect(toMarkdown(doc(p(t("a", "italic", "bold"), t("b", "bold"))))).toBe("***a*b**\n");
  });

  it("keeps spaces outside the marks", () => {
    expect(toMarkdown(doc(p(t("x ", "bold"), t("y"))))).toBe("**x** y\n");
    expect(toMarkdown(doc(p(t("x"), t(" y", "italic"))))).toBe("x *y*\n");
    expect(toMarkdown(doc(p(t("a", "bold"), t(" ", "bold"), t("b"))))).toBe("**a** b\n");
  });

  it("escapes text that would otherwise read as Markdown", () => {
    expect(toMarkdown(doc(p(t("1. không phải danh sách"))))).toBe("1\\. không phải danh sách\n");
    expect(toMarkdown(doc(p(t("# không phải tiêu đề"))))).toBe("\\# không phải tiêu đề\n");
    expect(toMarkdown(doc(p(t("- gạch đầu dòng"))))).toBe("\\- gạch đầu dòng\n");
    expect(toMarkdown(doc(p(t("> trích"))))).toBe("\\> trích\n");
    expect(toMarkdown(doc(p(t("a*b_c`d[e]f~g\\h"))))).toBe("a\\*b\\_c\\`d\\[e\\]f\\~g\\\\h\n");
    expect(toMarkdown(doc(p(t("<b>")))).trim()).toBe("\\<b>");
  });

  it("leaves #tags and ordinary text as they are", () => {
    expect(toMarkdown(doc(p(t("#việc #nhà"))))).toBe("#việc #nhà\n");
    expect(toMarkdown(doc(p(t("3 < 5, giá 10.000đ - 20%"))))).toBe("3 < 5, giá 10.000đ - 20%\n");
  });

  it("writes code blocks as they are, with a fence longer than any inside", () => {
    const block: PMNode = { type: "codeBlock", attrs: { language: "js" }, content: [t("const a = 1;\n```x\n*b*")] };
    expect(toMarkdown(doc(block))).toBe("````js\nconst a = 1;\n```x\n*b*\n````\n");
    expect(toMarkdown(doc({ type: "codeBlock", attrs: { language: null } }))).toBe("```\n```\n");
  });

  it("writes code marks holding backticks", () => {
    expect(toMarkdown(doc(p(t("a`b", "code"))))).toBe("`` a`b ``\n");
  });

  it("quotes every line of a quote", () => {
    expect(toMarkdown(doc({ type: "blockquote", content: [p(t("a")), p(t("b"))] }))).toBe("> a\n>\n> b\n");
  });

  it("writes line breaks, rules, and skips empty paragraphs", () => {
    expect(toMarkdown(doc(p(t("a"), { type: "hardBreak" }, t("b")), p(), { type: "horizontalRule" }, p(t("c"))))).toBe(
      "a  \nb\n\n---\n\nc\n",
    );
    expect(toMarkdown(doc(ul(li(p(t("a"), { type: "hardBreak" }, t("b"))))))).toBe("- a  \n  b\n");
  });

  it("writes nothing for an empty note", () => {
    expect(toMarkdown(doc())).toBe("");
    expect(toMarkdown(doc(p(), p()))).toBe("");
  });

  it("keeps the text of things it does not know", () => {
    expect(toMarkdown(doc({ type: "mystery", content: [p(t("vẫn còn", "sparkle"))] }))).toBe("vẫn còn\n");
  });

  it("keeps two links side by side apart", () => {
    const link = (text: string, href: string) => t(text, { type: "link", attrs: { href } });
    expect(toMarkdown(doc(p(link("a", "https://a.vn"), link("b", "https://b.vn"))))).toBe("[a](https://a.vn)[b](https://b.vn)\n");
    expect(toMarkdown(doc(p(link("a", "https://a.vn"), link("b", "https://a.vn"))))).toBe("[ab](https://a.vn)\n");
  });

  it("writes links whose address has spaces or brackets in angle brackets", () => {
    const link = (href: string) => toMarkdown(doc(p(t("a", { type: "link", attrs: { href } })))).trim();
    expect(link("https://x.com/a b")).toBe("[a](<https://x.com/a b>)");
    expect(link("https://x.com/(a)")).toBe("[a](<https://x.com/(a)>)");
    expect(link("https://x.com/<a>")).toBe("[a](<https://x.com/%3Ca%3E>)");
  });

  it("keeps a heading on one line: a line break in it becomes a space", () => {
    expect(toMarkdown(doc(h(2, t("a"), { type: "hardBreak" }, t("- b"))))).toBe("## a - b\n");
  });

  it("keeps a heading's last #, which would read as a closing mark", () => {
    expect(toMarkdown(doc(h(1, t("Issue #")), h(2, t("##")), h(1, t("C#"))))).toBe("# Issue \\#\n\n## \\##\n\n# C#\n");
  });

  it("escapes what would read as an HTML entity", () => {
    expect(toMarkdown(doc(p(t("&amp; &#169; &x; a & b"))))).toBe("\\&amp; \\&#169; \\&x; a & b\n");
  });

  it("never loses a character of plain text: only backslashes are added", () => {
    const unescape = (s: string) => s.replace(/\\([!-/:-@[-`{-~])/g, "$1");
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom("a", "1", ".", "#", "-", "*", "_", "`", "[", "]", "\\", "~", "<", ">", "đ", " ") }),
        (s) => {
          const text = s.trim();
          fc.pre(text !== "");
          expect(unescape(toMarkdown(doc(p(t(text)))))).toBe(`${text}\n`);
        },
      ),
    );
  });
});
