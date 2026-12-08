import {
  ISSUE_EDITOR_TABLE,
  issueEditorExpand,
  sanitizeIssueEditorHtml,
} from "@t3tools/client-runtime/issue-editor";
import { spaceVoiceTranscript } from "@t3tools/client-runtime/voice-input";
import { ISSUE_BODY_MAX_LENGTH, ISSUE_HTML_BODY_MAX_LENGTH } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  BoldIcon,
  ChevronsUpDownIcon,
  ItalicIcon,
  ListIcon,
  ListOrderedIcon,
  StrikethroughIcon,
  TableIcon,
} from "lucide-react";
import { useImperativeHandle, useRef, useState, type Ref } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";

export interface IssueRichTextEditorHandle {
  read: () => string | null;
  clear: () => void;
  focus: () => void;
  insertTranscript: (text: string) => void;
}

function rangeText(range: Range): string {
  const fragment = range.cloneContents();
  fragment.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
  return fragment.textContent ?? "";
}

function spaceTranscriptAtCaret(field: HTMLElement, selection: Selection | null, text: string) {
  if (!selection?.rangeCount || !selection.isCollapsed || !field.contains(selection.anchorNode)) {
    return text;
  }
  const range = selection.getRangeAt(0);
  const node = range.startContainer;
  const element = node instanceof Element ? node : node.parentElement;
  const block = element?.closest("div,p,li,blockquote,pre,th,td,summary,h1,h2,h3,h4,h5,h6");
  const container = block && field.contains(block) ? block : field;
  const before = range.cloneRange();
  const after = range.cloneRange();
  before.setStart(container, 0);
  after.setEnd(container, container.childNodes.length);
  return spaceVoiceTranscript(text, rangeText(before), rangeText(after), "auto");
}

export function IssueRichTextEditor({
  initialHtml,
  label,
  placeholder,
  disabled,
  readOnly = false,
  autofocus,
  compact,
  editorRef,
  onChange,
  onSubmit,
}: {
  readonly initialHtml: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly disabled: boolean;
  readonly readOnly?: boolean;
  readonly autofocus?: boolean;
  readonly compact?: boolean;
  readonly editorRef?: Ref<IssueRichTextEditorHandle>;
  readonly onChange: (html: string | null, empty: boolean) => void;
  readonly onSubmit: () => void;
}) {
  const gt = useGT();
  const field = useRef<HTMLDivElement>(null);
  const selection = useRef<Range | null>(null);
  const seed = useRef(initialHtml);
  const [activeFormats, setActiveFormats] = useState<ReadonlyArray<string>>([]);
  const [tooLong, setTooLong] = useState(false);
  const format = [
    { command: "bold", label: gt`Bold`, Icon: BoldIcon },
    { command: "italic", label: gt`Italic`, Icon: ItalicIcon },
    { command: "strikeThrough", label: gt`Strikethrough`, Icon: StrikethroughIcon },
    { command: "insertUnorderedList", label: gt`Bulleted list`, Icon: ListIcon },
    { command: "insertOrderedList", label: gt`Numbered list`, Icon: ListOrderedIcon },
    { command: "insertHTML", label: gt`Insert table`, Icon: TableIcon, html: ISSUE_EDITOR_TABLE },
    {
      command: "insertHTML",
      label: gt`Insert expand block`,
      Icon: ChevronsUpDownIcon,
      html: issueEditorExpand(gt`Details`),
    },
  ];
  const snapshot = (element: HTMLDivElement) => {
    const html = element.innerHTML;
    const text = element.textContent ?? "";
    return {
      html:
        html.length > ISSUE_HTML_BODY_MAX_LENGTH || text.length > ISSUE_BODY_MAX_LENGTH
          ? null
          : html,
      empty: !text.trim(),
    };
  };
  const publish = (element: HTMLDivElement) => {
    const draft = snapshot(element);
    setTooLong(draft.html === null);
    onChange(draft.html, draft.empty);
  };
  const rememberSelection = (element: HTMLDivElement, dictated = false) => {
    if (readOnly && !dictated) return;
    const active = element.ownerDocument.getSelection();
    if (active?.rangeCount && element.contains(active.anchorNode)) {
      selection.current = active.getRangeAt(0).cloneRange();
      setActiveFormats(
        format
          .filter(({ command, html }) => !html && element.ownerDocument.queryCommandState(command))
          .map(({ command }) => command),
      );
    }
  };
  const apply = (command: string, value?: string, dictated = false) => {
    const element = field.current;
    if (!element || disabled || (readOnly && !dictated)) return;
    const restoreSelection = dictated || element.ownerDocument.activeElement !== element;
    // The completed transcript can arrive before the recording's read-only state is lifted.
    if (readOnly) element.contentEditable = "true";
    element.focus();
    const active = element.ownerDocument.getSelection();
    const range = selection.current;
    if (restoreSelection && range && element.contains(range.commonAncestorContainer)) {
      active?.removeAllRanges();
      active?.addRange(range);
    }
    // The native editing command retains the DOM selection and joins the browser's undo history.
    element.ownerDocument.execCommand(
      command,
      false,
      dictated && value !== undefined ? spaceTranscriptAtCaret(element, active, value) : value,
    );
    if (command === "insertHTML") {
      element.querySelectorAll('summary[contenteditable="false"]').forEach((summary) => {
        summary.removeAttribute("contenteditable");
      });
    }
    rememberSelection(element, dictated);
    if (readOnly) element.contentEditable = "false";
    publish(element);
  };
  useImperativeHandle(editorRef, () => ({
    read: () => {
      if (!field.current) return null;
      const { html, empty } = snapshot(field.current);
      return empty ? null : html;
    },
    clear: () => {
      const element = field.current;
      if (!element) return;
      element.replaceChildren();
      selection.current = null;
      publish(element);
    },
    focus: () => field.current?.focus({ preventScroll: true }),
    insertTranscript: (text) => apply("insertText", text, true),
  }));

  return (
    <div className={compact ? undefined : "rounded-lg border border-border/60"}>
      <div
        role="toolbar"
        aria-label={gt`Formatting`}
        className={cn(
          "flex flex-wrap gap-1 border-b border-border/60 px-2 py-1",
          compact && "border-b-0",
        )}
      >
        {format.map(({ command, label, Icon, html }) => (
          <Button
            key={label}
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={label}
            aria-pressed={html ? undefined : activeFormats.includes(command)}
            title={label}
            disabled={disabled || readOnly}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => apply(command, html)}
          >
            <Icon aria-hidden className="size-3.5" />
          </Button>
        ))}
      </div>
      <div
        ref={(element) => {
          if (field.current === element) return;
          field.current = element;
          if (!element || element.dataset["initialized"] === "true") return;
          element.innerHTML = sanitizeIssueEditorHtml(seed.current);
          element.dataset["initialized"] = "true";
          if (compact) publish(element);
          else setTooLong(snapshot(element).html === null);
          if (autofocus) element.focus();
        }}
        role="textbox"
        aria-label={label}
        aria-multiline="true"
        aria-disabled={disabled}
        aria-readonly={readOnly}
        contentEditable={!disabled && !readOnly}
        tabIndex={disabled ? -1 : 0}
        data-placeholder={placeholder}
        className={cn(
          "issue-rich-text-editor max-h-80 overflow-auto px-3.5 py-2 text-sm wrap-anywhere outline-none",
          compact ? "min-h-[2lh]" : "min-h-36",
          "empty:before:pointer-events-none empty:before:text-muted-foreground/70 empty:before:content-[attr(data-placeholder)]",
        )}
        onInput={(event) => {
          publish(event.currentTarget);
          rememberSelection(event.currentTarget);
        }}
        onBlur={(event) => rememberSelection(event.currentTarget)}
        onMouseUp={(event) => rememberSelection(event.currentTarget)}
        onKeyUp={(event) => rememberSelection(event.currentTarget)}
        onPaste={(event) => {
          event.preventDefault();
          if (readOnly) return;
          event.currentTarget.ownerDocument.execCommand(
            "insertText",
            false,
            event.clipboardData.getData("text/plain"),
          );
        }}
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest("a")) event.preventDefault();
        }}
        onDrop={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (
            event.key === "Enter" &&
            (event.metaKey || event.ctrlKey) &&
            !event.shiftKey &&
            !event.altKey
          ) {
            event.preventDefault();
            if (!disabled && !event.repeat && snapshot(event.currentTarget).html !== null)
              onSubmit();
          }
        }}
      />
      {tooLong ? (
        <p role="alert" className="px-3.5 pb-2 text-sm text-destructive">
          {gt`This text is too long. Shorten it to continue.`}
        </p>
      ) : null}
    </div>
  );
}
