import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t2code/client-runtime/errors";
import {
  readSpacePageMarkdown,
  saveMarkdownToSpacePage,
} from "@t2code/client-runtime/spaces-markdown";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageSummary } from "@t2code/contracts/spaces";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as Clipboard from "expo-clipboard";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useState } from "react";
import { Share, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { uuidv4 } from "../../lib/uuid";
import { spacesEnvironment, useSpacesReadAccess } from "../../state/spaces";
import { markdownActionState } from "./agentActions";

/** Copy and share an open page as Markdown, and paste Markdown from the clipboard as blocks at its end. */
export function SpacesMarkdownActions(props: {
  readonly environmentId: EnvironmentId;
  readonly page: SpacePageSummary;
  readonly dirty: boolean;
  readonly pending: boolean;
  readonly focused: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const { environmentId, page } = props;
  const access = useSpacesReadAccess(environmentId);
  const canOperate = useAtomValue(spacesEnvironment.appendBlocks.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const capability = access.capability?.version === 2 ? access.capability : undefined;
  const allowed = markdownActionState({
    appendBlocks: capability?.features?.appendBlocks === true,
    writable: access.availability === "writable" && access.current(),
    canOperate,
    dirty: props.dirty,
    pending: props.pending,
    focused: props.focused,
    trashed: page.trash !== undefined,
    busy,
  });
  const settled = async <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>): Promise<A> => {
    const result = await executeAtomQuery(registry, atom, { refresh: true, reportFailure: false });
    if (result._tag === "Success") return result.value;
    throw squashAtomCommandFailure(result);
  };
  const readMarkdown = () =>
    readSpacePageMarkdown(
      { environmentId, pageId: page.id },
      {
        getPage: (input) => settled(spacesEnvironment.page({ environmentId, input })),
        readBlocks: (input) => settled(spacesEnvironment.blocks({ environmentId, input })),
        listChildren: (input) => settled(spacesEnvironment.pages({ environmentId, input })),
        ...(capability === undefined
          ? {}
          : {
              limits: {
                maxPageBlocks: capability.limits.maxPageBlocks,
                maxBlockWindowBlocks: capability.limits.maxBlockWindowBlocks,
              },
            }),
      },
    );
  const run = async (task: () => Promise<string | null>, failure: string) => {
    setBusy(true);
    setStatus(null);
    const outcome = await task().then(
      (text) => ({ text, failed: null }),
      (cause: unknown) => ({ text: null, failed: cause }),
    );
    setBusy(false);
    if (outcome.failed === null) setStatus(outcome.text);
    else Dialog.alert(failure, thrownErrorMessage(outcome.failed, resolve) || undefined);
  };
  const copy = () =>
    run(
      async () => {
        const { markdown } = await readMarkdown();
        return (await tryCopyTextWithHaptic(markdown, { target: "Markdown" }))
          ? gt`Copied as Markdown.`
          : gt`Could not copy this page.`;
      },
      gt`Couldn’t copy as Markdown`,
    );
  const share = () =>
    run(
      async () => {
        const { markdown } = await readMarkdown();
        await Share.share({ message: markdown });
        return null;
      },
      gt`Couldn’t share as Markdown`,
    );
  const paste = () =>
    run(
      async () => {
        const markdown = await Clipboard.getStringAsync();
        if (markdown.trim() === "") return gt`The clipboard has no text to paste.`;
        if (capability === undefined) return null;
        const saved = await saveMarkdownToSpacePage(
          {
            environmentId,
            markdown,
            target: {
              kind: "page",
              page: { id: page.id, spaceId: page.spaceId, title: page.title },
            },
          },
          {
            newId: uuidv4,
            canAppend: true,
            tables: capability.features?.tables === true,
            limits: capability.limits,
            createPage: () => Promise.reject(new Error("A page already exists.")),
            getPage: (input) => settled(spacesEnvironment.page({ environmentId, input })),
            appendBlocks: async (input) => {
              const result = await runAtomCommand(
                registry,
                spacesEnvironment.appendBlocks,
                { environmentId, input },
                { reportFailure: false },
              );
              if (result._tag === "Success") return result.value;
              throw squashAtomCommandFailure(result);
            },
          },
        );
        return saved.truncated
          ? gt`Pasted the first ${{ count: String(saved.saved) }} blocks.`
          : gt`Pasted as blocks.`;
      },
      gt`Couldn’t paste as blocks`,
    );
  return (
    <>
      <ControlPill
        variant="pill"
        label={gt`Copy as Markdown`}
        disabled={!allowed.copy}
        onPress={() => void copy()}
      />
      <ControlPill
        variant="pill"
        label={gt`Share as Markdown`}
        disabled={!allowed.share}
        onPress={() => void share()}
      />
      {capability?.features?.appendBlocks === true ? (
        <ControlPill
          variant="pill"
          label={gt`Paste as blocks`}
          disabled={!allowed.paste}
          onPress={() => void paste()}
        />
      ) : null}
      {status === null ? null : (
        <View className="w-full">
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
            {status}
          </Text>
        </View>
      )}
    </>
  );
}
