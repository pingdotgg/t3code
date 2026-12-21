import { useGT } from "gt-react";
import {
  BoldIcon,
  Heading2Icon,
  ItalicIcon,
  LinkIcon,
  ListIcon,
  ListChecksIcon,
  QuoteIcon,
  Redo2Icon,
  Undo2Icon,
  MessageCircleIcon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { mountEditor, type DocumentHandle } from "virtual:document-editor";
import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
import { TextFieldSpeechControls } from "~/speech/useTextFieldSpeech";
import { toastManager } from "~/components/ui/toast";
import { FileSurfaceAction } from "./fileSurfaceChrome";
import {
  changeFileSaveSession,
  useFileSaveSession,
  type FilePendingListener,
  type FileSaveTarget,
} from "./fileSaveSessions";
import { setProjectFileQueryData } from "./projectFilesQueryState";
import { DocumentAssistant } from "./DocumentAssistant";

const VIM = "Vim";

type Props = FileSaveTarget & {
  contents: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  onPendingChange: FilePendingListener;
  onUnavailable: () => void;
};

export default function DocumentEditor(props: Props) {
  const { environmentId, cwd, relativePath, contents, composerDraftTarget, onPendingChange } =
    props;
  const gt = useGT();
  const container = useRef<HTMLDivElement>(null);
  const handle = useRef<DocumentHandle | null>(null);
  const last = useRef(contents);
  const [selected, setSelected] = useState(false);
  const [vim, setVim] = useLocalStorage("sanucode.document.vim", false, Schema.Boolean);
  const [chat, setChat] = useState<"closed" | "open" | "hidden">("closed");
  const [version, setVersion] = useState(0);
  useFileSaveSession({ environmentId, cwd, relativePath }, onPendingChange);
  const onUnavailable = useStableCallback(props.onUnavailable);
  const persist = useStableCallback((markdown: string) => {
    last.current = markdown;
    setProjectFileQueryData(environmentId, cwd, relativePath, markdown);
    changeFileSaveSession({ environmentId, cwd, relativePath }, markdown);
  });

  const recover = useStableCallback((draft: string) => {
    toastManager.add({
      type: "warning",
      title: gt`The file changed elsewhere. Download your unsaved draft.`,
      description: relativePath,
      timeout: 0,
      actionProps: {
        children: gt`Download`,
        onClick: () => {
          const link = document.createElement("a");
          link.href = URL.createObjectURL(new Blob([draft], { type: "text/markdown" }));
          link.download = relativePath.split(/[\\/]/).at(-1) || relativePath;
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
        },
      },
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize external file replacements, keeping the editor and its undo history for local save echoes
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    if (handle.current && last.current === contents) {
      handle.current.setVim(vim);
      return;
    }
    if (handle.current) {
      const draft = handle.current.destroy({ discard: true });
      if (draft !== null && draft !== contents) recover(draft);
      setSelected(false);
      setVersion((value) => value + 1);
    }
    last.current = contents;
    handle.current = mountEditor(element, {
      markdown: contents,
      vim,
      onChange: persist,
      onSelection: setSelected,
    });
    if (!handle.current) onUnavailable();
  }, [contents, persist, onUnavailable, recover, vim]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flush the editor before the passive save lease releases on view or file changes
  useLayoutEffect(
    () => () => {
      handle.current?.destroy();
      handle.current = null;
    },
    [],
  );

  const ownerKey = JSON.stringify(["document", environmentId, cwd, relativePath]);
  const speech = useEnvironmentSpeechInput({
    environmentId,
    ownerKey,
    label: relativePath,
    offerSetup: false,
    readsActivity: false,
    readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
    commitDraft: (text) => handle.current?.insert(text),
  });
  const quote = () => {
    const selection = handle.current?.selection();
    if (!selection) return;
    const store = useComposerDraftStore.getState();
    const prompt = store.getComposerDraft(composerDraftTarget)?.prompt ?? "";
    store.setPrompt(
      composerDraftTarget,
      [prompt, relativePath + "\n" + selection.replace(/^/gm, "> ")].filter(Boolean).join("\n\n"),
    );
  };
  const actions = [
    ["undo", gt`Undo`, Undo2Icon],
    ["redo", gt`Redo`, Redo2Icon],
    ["heading", gt`Heading`, Heading2Icon],
    ["bold", gt`Bold`, BoldIcon],
    ["italic", gt`Italic`, ItalicIcon],
    ["link", gt`Add link`, LinkIcon],
    ["bulletedList", gt`Bulleted list`, ListIcon],
    ["checklist", gt`Checklist`, ListChecksIcon],
  ] as const;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-border/60 px-2 py-1">
        {actions.map(([name, label, Icon]) => (
          <FileSurfaceAction key={name} label={label} onPress={() => handle.current?.command(name)}>
            <Icon className="size-3.5" />
          </FileSurfaceAction>
        ))}
        <FileSurfaceAction
          label={VIM}
          pressed={vim}
          onPress={() => {
            setVim(!vim);
          }}
        >
          <span className="font-mono text-2xs">{VIM}</span>
        </FileSurfaceAction>
        <div className="flex flex-1 items-center justify-end">
          {selected ? (
            <FileSurfaceAction label={gt`Quote selection in composer`} onPress={quote}>
              <QuoteIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          <TextFieldSpeechControls speech={{ ...speech, ownerKey, shortcutLabel: null }} />
          <FileSurfaceAction
            label={gt`Document chat`}
            pressed={chat === "open"}
            onPress={() => setChat(chat === "open" ? "hidden" : "open")}
          >
            <MessageCircleIcon className="size-3.5" />
          </FileSurfaceAction>
        </div>
      </div>
      <div className="min-h-0 flex-1" ref={container} />
      {chat !== "closed" ? (
        <DocumentAssistant
          key={version}
          open={chat === "open"}
          ownerKey={ownerKey}
          environmentId={environmentId}
          editor={handle}
          selected={selected}
        />
      ) : null}
    </div>
  );
}
