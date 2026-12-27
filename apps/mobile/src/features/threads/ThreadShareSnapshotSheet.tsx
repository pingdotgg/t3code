import { LegendList } from "@legendapp/list/react-native";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildSharedThreadContent,
  SHARED_ITEM_LABELS,
  SHARED_VISIBILITY_LABELS,
  sharedThreadErrorMessage,
} from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CabriCodeSharedThreadCreateInput,
  CabriCodeSharedThreadVisibility,
} from "@t3tools/contracts/cabricodeCloud";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import { EnvironmentRequestInvalidError } from "@t3tools/contracts/environmentHttp";
import type { OrchestrationV2ThreadTranscript } from "@t3tools/contracts/orchestrationV2";
import { sanitizeSharedText } from "@t3tools/shared/cabricodeSharedText";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type Msg, msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useMemo, useState } from "react";
import { Platform, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useProject, useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { cabricodeAccount } from "../cloud/cabricodeAccount";
import { publishSharedThread, sharingOrganizationsAtom } from "../cloud/cabricodeSharedThreads";

const TITLE = msg("Share snapshot");

type Expiry = CabriCodeSharedThreadCreateInput["expiresInDays"];
const EXPIRIES: ReadonlyArray<{ readonly value: Expiry; readonly label: string | Msg }> = [
  { value: 1, label: msg("1 day") },
  { value: 7, label: msg("7 days") },
  { value: 30, label: msg("30 days") },
  { value: null, label: msg({ context: "a shared link that never expires" })`Never` },
];

type TranscriptState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly tooLong: boolean }
  | { readonly status: "ready"; readonly transcript: OrchestrationV2ThreadTranscript };

type PublishState =
  | { readonly status: "idle" }
  | { readonly status: "publishing" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "published"; readonly url: string };

const LIST_PADDING = { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 24 };
const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);
const cleanLine = (text: string) => sanitizeSharedText(text).trim() || "Untitled";

type SnapshotTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadShareSnapshotSheet({ route }: StaticScreenProps<SnapshotTarget>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environmentId, threadId } = route.params;
  const thread = useThreadShell(
    useMemo(() => scopeThreadRef(environmentId, threadId), [environmentId, threadId]),
  );
  const projectId = thread?.projectId;
  const project = useProject(
    useMemo(
      () => (projectId === undefined ? null : scopeProjectRef(environmentId, projectId)),
      [environmentId, projectId],
    ),
  );
  const organizations = useAtomValue(sharingOrganizationsAtom);
  const reloadOrganizations = useAtomRefresh(sharingOrganizationsAtom);
  const activeOrganizationId = Option.getOrNull(
    AsyncResult.value(useAtomValue(cabricodeAccount.activeOrgAtom)),
  )?.activeOrganizationId;
  const loadTranscript = useAtomCommand(orchestrationEnvironment.threadTranscript, {
    reportFailure: false,
  });
  const publishSnapshot = useAtomCommand(publishSharedThread, { reportFailure: false });
  const [transcript, setTranscript] = useState<TranscriptState>({ status: "loading" });
  const [pickedOrgId, setPickedOrgId] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<CabriCodeSharedThreadVisibility>("org");
  const [expiresInDays, setExpiresInDays] = useState<Expiry>(7);
  const [includeReasoning, setIncludeReasoning] = useState(false);
  const [publishing, setPublishing] = useState<PublishState>({ status: "idle" });
  const [copied, setCopied] = useState(false);
  const busy = publishing.status === "publishing";
  const close = () => navigation.goBack();
  // The link is shown only once, so a dismiss while it is made would lose it.
  usePreventRemove(busy, () => {});

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the transcript from the thread's machine when the sheet opens
  useEffect(() => {
    let current = true;
    void loadTranscript({ environmentId, input: { threadId } }).then((result) => {
      if (!current) return;
      if (result._tag === "Success") {
        setTranscript({ status: "ready", transcript: result.value });
        return;
      }
      const error = squashAtomCommandFailure(result);
      setTranscript({
        status: "failed",
        tooLong:
          isEnvironmentRequestInvalidError(error) && error.reason === "thread_transcript_too_large",
      });
    });
    return () => {
      current = false;
    };
  }, [environmentId, loadTranscript, threadId]);

  const repositoryIdentity = project?.repositoryIdentity;
  const branch = thread?.branch ?? null;
  const built = useMemo(
    () =>
      transcript.status === "ready"
        ? buildSharedThreadContent(transcript.transcript, {
            includeReasoning,
            repository: repositoryIdentity ? repositoryGroupingKeyOf(repositoryIdentity) : null,
            branch,
          })
        : null,
    [branch, includeReasoning, repositoryIdentity, transcript],
  );
  const content = built !== null && Result.isSuccess(built) ? built.success : null;
  const title =
    transcript.status === "ready" ? cleanLine(thread?.title ?? transcript.transcript.title) : "";
  const projectTitle = cleanLine(
    project ? (scratchProjectDefaultLabel(project, m) ?? project.title) : "",
  );
  const orgs = AsyncResult.isSuccess(organizations) ? organizations.value : null;
  const wantedOrgId = pickedOrgId ?? activeOrganizationId;
  const org =
    orgs?.find(({ id }) => id === wantedOrgId) ?? (orgs?.length === 1 ? orgs[0] : undefined);

  const publish = async () => {
    if (content === null || org === undefined) return;
    setPublishing({ status: "publishing" });
    const result = await publishSnapshot({
      orgId: org.id,
      snapshot: {
        environmentId,
        threadId,
        title,
        projectTitle,
        visibility,
        expiresInDays,
        content,
      },
    });
    if (result._tag === "Success") {
      setPublishing({ status: "published", url: result.value.url });
    } else if (isAtomCommandInterrupted(result)) {
      setPublishing({ status: "idle" });
    } else {
      setPublishing({
        status: "failed",
        message: sharedThreadErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };

  const copy = async (url: string) => {
    if (await tryCopyTextWithHaptic(url, { target: "snapshot link" })) setCopied(true);
    else Dialog.alert(gt`Could not copy`, gt`Try again.`);
  };

  const share = (url: string) => {
    // Android ignores `url`; iOS turns a `message` URL into plain text instead of a link preview.
    Share.share(Platform.OS === "ios" ? { url } : { message: url }).catch(() => {
      Dialog.alert(gt`Could not share the link`, gt`Copy it instead.`);
    });
  };

  const problem =
    transcript.status === "failed" && !transcript.tooLong
      ? gt`Check that its environment is connected and up to date, then try again.`
      : transcript.status === "failed" || (built !== null && content === null)
        ? gt`This conversation is too long to share.`
        : publishing.status === "failed"
          ? publishing.message
          : null;

  const form = (
    <View className="gap-5 pb-3">
      <Text className="text-sm leading-normal text-foreground-secondary">
        <T>
          Publishes a read-only copy of this conversation as it is now. Commands, diffs, files and
          attachments are left out, and later messages are not added.
        </T>
      </Text>
      {AsyncResult.isFailure(organizations) ? (
        <View className="gap-2">
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            <T>Could not load your organizations.</T>
          </Text>
          <Button size="compact" label={gt`Try again`} onPress={reloadOrganizations} />
        </View>
      ) : (
        <ListSection title={gt`Organization`} separated>
          {(orgs ?? []).map(({ id, name }) => (
            <ListChoiceRow
              key={id}
              label={name}
              selected={id === org?.id}
              disabled={busy}
              onPress={() => setPickedOrgId(id)}
            />
          ))}
        </ListSection>
      )}
      <ListSection title={gt`Who can read it`} separated>
        {(["org", "link"] as const).map((value) => (
          <ListChoiceRow
            key={value}
            label={m(SHARED_VISIBILITY_LABELS[value])}
            selected={value === visibility}
            disabled={busy}
            onPress={() => {
              setVisibility(value);
              // A link that anyone can use has to end.
              if (value === "link" && expiresInDays === null) setExpiresInDays(7);
            }}
          />
        ))}
      </ListSection>
      <View className="gap-2">
        <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
          <T>Expires after</T>
        </Text>
        <SegmentedControl
          options={EXPIRIES.filter(({ value }) => visibility === "org" || value !== null).map(
            ({ value, label }) => ({ value: String(value), label: m(label) }),
          )}
          selected={String(expiresInDays)}
          onSelect={(value) => {
            const expiry = EXPIRIES.find((option) => String(option.value) === value);
            if (expiry && !busy) setExpiresInDays(expiry.value);
          }}
        />
      </View>
      <ListSection>
        <ListToggleRow
          label={gt`Include reasoning summaries`}
          value={includeReasoning}
          disabled={busy}
          onValueChange={setIncludeReasoning}
        />
      </ListSection>
      <View className="gap-1.5 px-2">
        <Text accessibilityRole="header" className="font-t3-medium text-sm text-foreground">
          <T>What will be shared</T>
        </Text>
        <Text className="text-xs text-foreground-muted">
          <T>
            Known secret formats are removed automatically, but some can be missed. Read the preview
            before you publish.
          </T>
        </Text>
        {content !== null ? (
          <View className="pt-2">
            <Text className="font-t3-medium text-sm text-foreground">{title}</Text>
            <Text className="text-xs text-foreground-muted">
              {[projectTitle, content.repository, content.branch].filter(Boolean).join(" · ")}
            </Text>
            {content.items.length === 0 ? (
              <Text className="pt-2 text-sm text-foreground-muted">
                <T>There is nothing to share yet.</T>
              </Text>
            ) : null}
          </View>
        ) : transcript.status === "loading" ? (
          <Text className="pt-2 text-sm text-foreground-muted">
            <T>Loading the conversation…</T>
          </Text>
        ) : null}
      </View>
    </View>
  );

  const body =
    publishing.status === "published" ? (
      <View className="flex-1 gap-5 px-5 pt-4">
        <View className="gap-2">
          <View className="rounded-2xl border border-input-border bg-input px-3.5 py-3">
            <Text selectable numberOfLines={3} className="text-sm text-foreground">
              {publishing.url}
            </Text>
          </View>
          <Text className="px-1 text-xs text-foreground-muted">
            {visibility === "link"
              ? gt`Anyone with this link can read the copy. The link is shown only once, so copy it now.`
              : gt`Members of the organization can open this link after they sign in.`}
          </Text>
        </View>
        <View className="flex-row gap-3">
          <View className="flex-1">
            <Button
              label={copied ? gt`Copied` : gt`Copy`}
              icon={copied ? "checkmark" : "doc.on.doc"}
              fullWidth
              onPress={() => void copy(publishing.url)}
            />
          </View>
          <View className="flex-1">
            <Button
              label={gt`Share`}
              icon="square.and.arrow.up"
              tone="primary"
              fullWidth
              onPress={() => share(publishing.url)}
            />
          </View>
        </View>
      </View>
    ) : (
      <View className="flex-1">
        <LegendList
          renderScrollComponent={NativeScrollView}
          estimatedItemSize={120}
          className="flex-1"
          nestedScrollEnabled
          contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
          contentContainerStyle={LIST_PADDING}
          ListHeaderComponent={form}
          data={content?.items ?? []}
          keyExtractor={(_, index) => String(index)}
          renderItem={({ item }) => (
            <View className="gap-1 px-2 pb-4">
              <Text className="font-t3-medium text-xs text-foreground-muted">
                {m(SHARED_ITEM_LABELS[item.kind])}
              </Text>
              <Text className="text-sm text-foreground">{item.text}</Text>
            </View>
          )}
        />
        <View
          className="gap-2 border-t border-border-subtle px-5 pt-3"
          style={{ paddingBottom: Math.max(insets.bottom, 16) }}
        >
          {problem !== null ? (
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {problem}
            </Text>
          ) : null}
          <Button
            label={busy ? gt`Publishing…` : gt`Publish snapshot`}
            tone="primary"
            fullWidth
            loading={busy}
            disabled={org === undefined || !content?.items.length}
            onPress={() => void publish()}
          />
        </View>
      </View>
    );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader
          presentation="native"
          title={m(TITLE)}
          onClose={close}
          dismissDisabled={busy}
        />
        {body}
      </View>
    );
  }
  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{body}</ScreenContent>
    </View>
  );
}
