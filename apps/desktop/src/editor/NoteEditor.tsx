/**
 * The note editor: Markdown-style typing (`# `, `- `, `1. `, `[ ] `, `> `, `**b**`…), a
 * checklist, a small menu over selected text, and links that open in the browser on
 * Ctrl+Click. Content lives in the note's Y.Doc, so every window shows the same thing.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { wrappingInputRule } from "@tiptap/core";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { Placeholder } from "@tiptap/extensions";
import type { LocalDoc } from "@ghichu/local-store/doc";
import { Icon } from "../icons/Icon";
import { autoLinkable, normalizeLink } from "./links";
import { TagMarks } from "./tagMarks";

/**
 * Unikey (Telex) turns "[" into "ơ" and "]" into "ư", so typing "[ ] " gives "ơ ư ". A line
 * starting with exactly that is read as the checklist shortcut too.
 */
export const UNIKEY_CHECKBOX = /^\s*(ơ ư|ơư)\s$/;

const ChecklistItem = TaskItem.extend({
  addInputRules() {
    return [
      ...(this.parent?.() ?? []),
      wrappingInputRule({ find: UNIKEY_CHECKBOX, type: this.type, getAttributes: () => ({ checked: false }) }),
    ];
  },
});

function openLink(href: string | null) {
  // A pasted note may hold "example.com" as the href: open it the way it is shown.
  const url = href === null ? null : normalizeLink(href);
  if (url) void invoke("open_link", { url }).catch(() => {});
}

function Menu({ editor }: { editor: Editor }) {
  const active = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      strike: e.isActive("strike"),
      code: e.isActive("code"),
      heading: e.isActive("heading"),
      task: e.isActive("taskList"),
      link: (e.getAttributes("link").href as string | undefined) ?? null,
    }),
  });
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), [draft !== null]);

  const run = (f: (c: ReturnType<Editor["chain"]>) => ReturnType<Editor["chain"]>) => f(editor.chain().focus()).run();
  const applyLink = () => {
    const href = draft === null ? null : normalizeLink(draft);
    if (draft !== null && draft.trim() === "") run((c) => c.extendMarkRange("link").unsetLink());
    else if (href) run((c) => c.extendMarkRange("link").setLink({ href }));
    else return; // keep the box open: not a link we allow
    setDraft(null);
  };

  const button = (label: ReactNode, title: string, on: boolean, action: () => void) => (
    <button
      type="button"
      className={on ? "on" : undefined}
      title={title}
      aria-label={title}
      aria-pressed={on}
      // Keep the selection: a mousedown on the button would otherwise blur the editor.
      onMouseDown={(e) => e.preventDefault()}
      onClick={action}
    >
      {label}
    </button>
  );

  return (
    <BubbleMenu editor={editor} className="bubble" options={{ placement: "top" }}>
      {draft === null ? (
        <>
          {button("B", "Đậm (Ctrl+B)", active.bold, () => run((c) => c.toggleBold()))}
          {button("I", "Nghiêng (Ctrl+I)", active.italic, () => run((c) => c.toggleItalic()))}
          {button("S", "Gạch ngang (Ctrl+Shift+S)", active.strike, () => run((c) => c.toggleStrike()))}
          {button("</>", "Mã (Ctrl+E)", active.code, () => run((c) => c.toggleCode()))}
          {button("H", "Tiêu đề", active.heading, () => run((c) => c.toggleHeading({ level: 2 })))}
          {button("☐", "Việc cần làm (Ctrl+Shift+9)", active.task, () => run((c) => c.toggleTaskList()))}
          {button(<Icon name="link" size={18} />, "Gắn link", active.link !== null, () => setDraft(active.link ?? ""))}
          {active.link ? button(<Icon name="open" size={18} />, "Mở link", false, () => openLink(active.link)) : null}
        </>
      ) : (
        <div className="link-box">
          <input
            ref={input}
            className="link-input"
            value={draft}
            placeholder="Dán link vào đây"
            aria-label="Địa chỉ link"
            aria-invalid={draft.trim() !== "" && normalizeLink(draft) === null}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyLink();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setDraft(null);
                editor.commands.focus();
              }
            }}
            onBlur={() => setDraft(null)}
          />
          <p>Enter gắn link · Esc hủy · Để trống để gỡ</p>
        </div>
      )}
    </BubbleMenu>
  );
}

/** `readOnly`: shown, not edited (a note in the trash). `header` scrolls with the text, above it. */
export function NoteEditor({ note, readOnly = false, header }: { note: LocalDoc; readOnly?: boolean; header?: ReactNode }) {
  const editor = useEditor({
    editable: !readOnly,
    extensions: [
      StarterKit.configure({
        // Undo/redo must come from Yjs, not ProseMirror, when the content is a Y.Doc.
        undoRedo: false,
        link: {
          openOnClick: false,
          autolink: true,
          linkOnPaste: true,
          defaultProtocol: "https",
          // Every way a link gets in (menu, typing, paste, Yjs content) goes through these.
          isAllowedUri: (url) => normalizeLink(url) !== null,
          shouldAutoLink: autoLinkable,
        },
      }),
      TaskList,
      ChecklistItem.configure({
        nested: true,
        a11y: {
          checkboxLabel: (node, checked) =>
            `${checked ? "Đã xong" : "Chưa xong"}: ${node.textContent || "việc trống"}`,
        },
      }),
      Placeholder.configure({ placeholder: "Viết gì đó…" }),
      TagMarks,
      Collaboration.configure({ document: note.doc }),
    ],
    autofocus: "end",
    editorProps: {
      handleClick(_view, _pos, event) {
        const a = (event.target as HTMLElement | null)?.closest("a");
        if (!a) return false;
        if (event.ctrlKey || event.metaKey) {
          openLink(a.getAttribute("href"));
          return true;
        }
        return false;
      },
    },
  });

  useEffect(() => {
    if (editor && editor.isEditable === readOnly) editor.setEditable(!readOnly);
  }, [editor, readOnly]);

  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;
    // A link in the note never makes the window itself navigate, whatever the click.
    const stop = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest("a")) e.preventDefault();
    };
    dom.addEventListener("click", stop);
    dom.addEventListener("auxclick", stop);
    return () => {
      dom.removeEventListener("click", stop);
      dom.removeEventListener("auxclick", stop);
    };
  }, [editor]);

  return (
    <>
      {editor && !readOnly ? <Menu editor={editor} /> : null}
      <div className="editor">
        {header}
        <EditorContent editor={editor} className="content" />
      </div>
    </>
  );
}
