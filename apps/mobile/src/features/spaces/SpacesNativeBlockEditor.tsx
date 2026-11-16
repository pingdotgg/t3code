import { m } from "../../i18n/messages";
import { msg, useGT, T } from "gt-react-native";
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useEffect, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { Pressable, Text, View, type NativeSyntheticEvent, type ViewProps } from "react-native";

import type { SpacesNativePublication } from "./nativeSpacesPublication";
import type { SpacesNativeMark, SpacesNativeSnapshot } from "./nativeSpacesProtocol";

interface EditorHandle {
  format: (commandJson: string) => Promise<boolean>;
  history: (backwards: boolean, revision: number) => Promise<boolean>;
  focus: () => Promise<void>;
  blur: () => Promise<void>;
  freeze: () => Promise<string | null>;
  resume: (revision: number) => Promise<boolean>;
}

interface NativeProps extends ViewProps {
  ref?: Ref<EditorHandle>;
  documentJson: string;
  editable: boolean;
  onSpacesChange: (event: NativeSyntheticEvent<SpacesNativeSnapshot>) => void;
  onSpacesSelection: (event: NativeSyntheticEvent<SpacesNativeSnapshot>) => void;
  onSpacesLimit: () => void;
}

function resolveNativeEditor() {
  try {
    const module = requireOptionalNativeModule<{ readonly richRunBridgeRevision?: number }>(
      "T2SpacesEditor",
    );
    return module?.richRunBridgeRevision === 2
      ? requireNativeView<NativeProps>("T2SpacesEditor")
      : null;
  } catch {
    return null;
  }
}
const NativeEditor = resolveNativeEditor();
export const spacesNativeEditorAvailable = NativeEditor !== null;

export function SpacesNativeBlockEditor({
  publication,
  editable = true,
  onDone,
  onCompositionChange,
  onPublicationBlockedChange,
  assertCurrent,
}: {
  publication: SpacesNativePublication;
  editable?: boolean;
  onDone?: () => Promise<void>;
  onCompositionChange?: (composing: boolean) => void;
  onPublicationBlockedChange?: (blocked: boolean) => void;
  assertCurrent?: () => void;
}) {
  const gt = useGT();

  const editor = useRef<EditorHandle>(null);
  const state = useSyncExternalStore(publication.subscribe, publication.getSnapshot);
  const [error, setError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [paused, setPaused] = useState(false);

  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Focus the native view after its ref attaches on mount.
  useEffect(() => {
    void editor.current?.focus().catch(() => setError(m(msg("Could not focus the native editor"))));
  }, []);

  function receive(event: NativeSyntheticEvent<SpacesNativeSnapshot>, change: boolean) {
    publication.receive(event.nativeEvent, change);
    const current = publication.getSnapshot();
    onCompositionChange?.(current.observed.composing);
    onPublicationBlockedChange?.(current.blocked);
  }

  function command(run: (handle: EditorHandle) => Promise<boolean>) {
    const handle = editor.current;
    if (!editable || !handle) {
      setError(gt`Restore edit access before changing this input`);
      return Promise.resolve();
    }
    return Promise.resolve()
      .then(() => {
        if (editor.current !== handle) throw new Error("This native input is no longer mounted");
        assertCurrent?.();
        return run(handle);
      })
      .then(
        (accepted) =>
          setError(
            accepted ? null : gt`Selection changed, input is paused or the block limit was reached`,
          ),
        (cause: unknown) =>
          setError(cause instanceof Error ? cause.message : gt`Could not update native input`),
      );
  }

  function format(mark: SpacesNativeMark) {
    const current = publication.getSnapshot().observed;
    return command((handle) => handle.format(publication.formatCommand(mark, current)));
  }

  function history(backwards: boolean) {
    const expected = publication.getSnapshot().observed;
    return command((handle) => handle.history(backwards, publication.historyRevision(expected)));
  }

  function done() {
    if (!onDone || finishing) return;
    const handle = editor.current;
    if (!handle) {
      setError(gt`The native input is unavailable`);
      return;
    }
    setFinishing(true);
    const completion = Promise.resolve()
      .then(() => {
        if (editor.current !== handle) throw new Error("This native input is no longer mounted");
        return handle.freeze();
      })
      .then(async (frozen) => {
        if (!frozen) {
          setError(gt`Finish the current composition before closing this input`);
          return;
        }
        if (editor.current !== handle) throw new Error("This native input is no longer mounted");
        setPaused(true);
        publication.receive(JSON.parse(frozen), true);
        const current = publication.getSnapshot();
        if (current.blocked || current.observed.composing) {
          setError(current.error ?? gt`The native input is still composing`);
          return;
        }
        await onDone();
      });
    void completion.then(
      () => setFinishing(false),
      (cause: unknown) => {
        setError(cause instanceof Error ? cause.message : gt`Could not retain this input`);
        setFinishing(false);
      },
    );
  }

  const { composing: _composing, typing: _typing, ...document } = state.admitted;
  const disabled = !editable || state.observed.composing || paused || finishing;
  return (
    <View>
      <View className="flex-row flex-wrap gap-4 pb-2">
        {(["bold", "italic", "code"] as const).map((mark) => (
          <Pressable
            key={mark}
            accessibilityRole="button"
            accessibilityLabel={gt`Toggle ${{ value1: String(mark === "code" ? "inline code" : mark) }}`}
            accessibilityState={{
              checked: publication.markState(mark),
              disabled: disabled || state.blocked,
            }}
            disabled={disabled || state.blocked}
            onPress={() => void format(mark)}
          >
            <Text className="text-foreground">
              {mark === "code" ? gt`Inline code` : mark === "bold" ? gt`Bold` : gt`Italic`}
              {publication.markState(mark) === "mixed" ? gt` (mixed)` : ""}
            </Text>
          </Pressable>
        ))}
        <Pressable
          accessibilityRole="button"
          disabled={disabled}
          accessibilityLabel={gt`Undo local input`}
          onPress={() => void history(true)}
        >
          <Text className="text-foreground">
            <T>Undo input</T>
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={disabled}
          accessibilityLabel={gt`Redo local input`}
          onPress={() => void history(false)}
        >
          <Text className="text-foreground">
            <T>Redo input</T>
          </Text>
        </Pressable>
        {onDone ? (
          <Pressable
            accessibilityRole="button"
            disabled={finishing || state.observed.composing}
            onPress={() => void done()}
          >
            <Text className="text-foreground">
              <T>Done editing</T>
            </Text>
          </Pressable>
        ) : null}
        {paused ? (
          <Pressable
            accessibilityRole="button"
            disabled={!editable || finishing}
            onPress={() =>
              void command(async (handle) => {
                const resumed = await handle.resume(publication.getSnapshot().observed.revision);
                if (resumed) setPaused(false);
                return resumed;
              })
            }
          >
            <Text className="text-foreground">
              <T>Resume input</T>
            </Text>
          </Pressable>
        ) : null}
      </View>
      {NativeEditor ? (
        <NativeEditor
          ref={editor}
          style={{ height: 220 }}
          editable={editable}
          documentJson={JSON.stringify(document)}
          onSpacesChange={(event) => receive(event, true)}
          onSpacesSelection={(event) => receive(event, false)}
          onSpacesLimit={() => setError(gt`Block limit reached. Try a smaller text replacement.`)}
        />
      ) : (
        <Text className="text-foreground">
          <T>Update this device’s app to use the native Spaces editor.</T>
        </Text>
      )}
      <Text className="text-foreground-muted">
        <T>Limit: 16,384 UTF-16 units and 1,024 styled runs. Large pastes may need to be split.</T>
      </Text>
      {state.error || error ? (
        <Text accessibilityRole="alert" className="text-destructive">
          {state.error ?? error}
        </Text>
      ) : null}
    </View>
  );
}
