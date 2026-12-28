import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  buildSharedThreadContent,
  SHARED_ITEM_LABELS,
  SHARED_VISIBILITY_LABELS,
  sharedThreadErrorMessage,
} from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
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
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type Msg, msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useMemo, useState } from "react";

import {
  publishSharedThread,
  sharingOrganizationsAtom,
} from "../../cloud/cabricodeSharedThreads.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, shareUrl } from "../../ui/uikit.ts";
import { ChoiceRow, ToggleRow } from "../settings/controls.tsx";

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

const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);
const cleanLine = (text: string) => sanitizeSharedText(text).trim() || "Untitled";

/** apps/mobile's ThreadShareSnapshotSheet: publishes a read-only copy of the thread. */
export function ThreadShareSnapshotScreen() {
  const theme = useTheme();
  const m = useMessages();
  const bottomInset = useBottomInset();
  const { environmentId, threadId } = useRoute().params as DetailRoutes["ThreadShareSnapshot"];
  const thread = useAtomValue(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const project = useAtomValue(projectAtomOrNone(environmentId, thread?.projectId));
  const organizations = useAtomValue(sharingOrganizationsAtom);
  const reloadOrganizations = useAtomRefresh(sharingOrganizationsAtom);
  const [transcript, setTranscript] = useState<TranscriptState>({ status: "loading" });
  const [pickedOrgId, setPickedOrgId] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<CabriCodeSharedThreadVisibility>("org");
  const [expiresInDays, setExpiresInDays] = useState<Expiry>(7);
  const [includeReasoning, setIncludeReasoning] = useState(false);
  const [publishing, setPublishing] = useState<PublishState>({ status: "idle" });
  const [copied, setCopied] = useState(false);
  const busy = publishing.status === "publishing";

  useEffect(() => {
    let current = true;
    void runAtomCommand(
      appAtomRegistry,
      orchestrationEnvironment.threadTranscript,
      { environmentId, input: { threadId } },
      { reportFailure: false },
    ).then((result) => {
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
  }, [environmentId, threadId]);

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
  // This app does not know the active organization, so with several the person names one.
  const org =
    orgs?.find(({ id }) => id === pickedOrgId) ?? (orgs?.length === 1 ? orgs[0] : undefined);

  const publish = async () => {
    if (content === null || org === undefined) return;
    setPublishing({ status: "publishing" });
    const result = await runAtomCommand(
      appAtomRegistry,
      publishSharedThread,
      {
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
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      setPublishing({ status: "published", url: result.value.url });
    } else if (isAtomCommandInterrupted(result)) {
      setPublishing({ status: "idle" });
    } else {
      setPublishing({
        status: "failed",
        message: sharedThreadErrorMessage(squashAtomCommandFailure(result), mNow),
      });
    }
  };

  if (publishing.status === "published") {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <ScrollPage gap={20} paddingTop={16} paddingBottom={24} paddingHorizontal={20}>
          <View key="link" layout={{ gap: 8 }}>
            <View
              layout={{ padding: 14, borderWidth: 1 }}
              style={{
                background: theme.inputBackground,
                borderColor: theme.inputBorder,
                cornerRadius: 16,
              }}
            >
              <Text fontSize={14} color={theme.foreground} numberOfLines={3}>
                {publishing.url}
              </Text>
            </View>
            <Text fontSize={12} color={theme.muted} numberOfLines={0}>
              {visibility === "link"
                ? m(
                    msg(
                      "Anyone with this link can read the copy. The link is shown only once, so copy it now.",
                    ),
                  )
                : m(msg("Members of the organization can open this link after they sign in."))}
            </Text>
          </View>
          <View key="actions" layout={{ flexDirection: "row", gap: 12 }}>
            <View layout={{ flex: 1 }}>
              <Button
                label={copied ? m(msg("Copied")) : m(msg("Copy"))}
                icon={copied ? "checkmark" : "doc.on.doc"}
                fullWidth
                onPress={() => {
                  copyText(publishing.url);
                  setCopied(true);
                }}
              />
            </View>
            <View layout={{ flex: 1 }}>
              <Button
                label={m(msg("Share"))}
                icon="square.and.arrow.up"
                tone="primary"
                fullWidth
                onPress={() => shareUrl(publishing.url)}
              />
            </View>
          </View>
        </ScrollPage>
      </View>
    );
  }

  const problem =
    transcript.status === "failed" && !transcript.tooLong
      ? m(msg("Check that its environment is connected and up to date, then try again."))
      : transcript.status === "failed" || (built !== null && content === null)
        ? m(msg("This conversation is too long to share."))
        : publishing.status === "failed"
          ? publishing.message
          : null;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <View layout={{ flex: 1 }}>
        <ScrollPage lazy gap={20} paddingTop={16} paddingBottom={24} paddingHorizontal={20}>
          <Text key="about" fontSize={14} color={theme.secondary} numberOfLines={0}>
            {m(
              msg(
                "Publishes a read-only copy of this conversation as it is now. Commands, diffs, files and attachments are left out, and later messages are not added.",
              ),
            )}
          </Text>
          {AsyncResult.isFailure(organizations) ? (
            <View key="organizations-failed" layout={{ gap: 8 }}>
              <Text fontSize={14} color={theme.danger} numberOfLines={0}>
                {m(msg("Could not load your organizations."))}
              </Text>
              <Button compact label={m(msg("Try again"))} onPress={reloadOrganizations} />
            </View>
          ) : (
            <GroupedSection key="organizations" separated title={m(msg("Organization"))}>
              {(orgs ?? []).map(({ id, name }) => (
                <ChoiceRow
                  key={id}
                  title={name}
                  selected={id === org?.id}
                  disabled={busy}
                  onPress={() => setPickedOrgId(id)}
                />
              ))}
            </GroupedSection>
          )}
          <GroupedSection key="visibility" separated title={m(msg("Who can read it"))}>
            {(["org", "link"] as const).map((value) => (
              <ChoiceRow
                key={value}
                title={m(SHARED_VISIBILITY_LABELS[value])}
                selected={value === visibility}
                disabled={busy}
                onPress={() => {
                  setVisibility(value);
                  // A link that anyone can use has to end.
                  if (value === "link" && expiresInDays === null) setExpiresInDays(7);
                }}
              />
            ))}
          </GroupedSection>
          <View key="expiry" layout={{ gap: 8 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.muted}>
              {m(msg("Expires after"))}
            </Text>
            <SegmentedControl
              // The native control keeps its segments, so a shorter list needs a new one.
              key={visibility}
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
          <GroupedSection key="reasoning">
            <ToggleRow
              title={m(msg("Include reasoning summaries"))}
              value={includeReasoning}
              disabled={busy}
              onChange={setIncludeReasoning}
            />
          </GroupedSection>
          <View key="preview" layout={{ gap: 6 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {m(msg("What will be shared"))}
            </Text>
            <Text fontSize={12} color={theme.muted} numberOfLines={0}>
              {m(
                msg(
                  "Known secret formats are removed automatically, but some can be missed. Read the preview before you publish.",
                ),
              )}
            </Text>
            {content !== null ? (
              <>
                <Text
                  fontSize={14}
                  fontWeight="medium"
                  color={theme.foreground}
                  numberOfLines={0}
                  layout={{ paddingTop: 8 }}
                >
                  {title}
                </Text>
                <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                  {[projectTitle, content.repository, content.branch].filter(Boolean).join(" · ")}
                </Text>
              </>
            ) : null}
            {transcript.status === "loading" ? (
              <Text fontSize={14} color={theme.muted}>
                {m(msg("Loading the conversation…"))}
              </Text>
            ) : content?.items.length === 0 ? (
              <Text fontSize={14} color={theme.muted}>
                {m(msg("There is nothing to share yet."))}
              </Text>
            ) : null}
          </View>
          {content?.items.map((item, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- a fixed copy, never reordered
            <View key={`item:${index}`} layout={{ gap: 4 }}>
              <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                {m(SHARED_ITEM_LABELS[item.kind])}
              </Text>
              <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
                {item.text}
              </Text>
            </View>
          ))}
        </ScrollPage>
      </View>
      <View
        layout={{
          gap: 8,
          paddingTop: 12,
          paddingBottom: bottomInset + 16,
          paddingLeft: 20,
          paddingRight: 20,
        }}
      >
        {problem === null ? null : (
          <Text fontSize={14} color={theme.danger} numberOfLines={0}>
            {problem}
          </Text>
        )}
        <Button
          label={busy ? m(msg("Publishing…")) : m(msg("Publish snapshot"))}
          tone="primary"
          fullWidth
          disabled={busy || org === undefined || !content?.items.length}
          onPress={() => void publish()}
        />
      </View>
    </View>
  );
}
