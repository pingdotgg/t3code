import { T, useGT, useMessages, Var, select } from "gt-react-native";

import { Button } from "./ui/Button";
import * as Dialog from "./ui/Dialog";
import { useOpenPullRequest } from "../native/useOpenPullRequest";
import { SourceFileSurface } from "../features/files/SourceFileSurface";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import {
  IssueTrackerKind,
  type ComposerContextRecord,
  type ElementContextSource,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  issueLaunchGapNote,
  issueTrackerName,
  type IssueLaunchContextRecord,
} from "@t3tools/client-runtime/issue-launch";
import { useFormattingLocale } from "../i18n/formattingLocale";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../lib/changeRequestTerm";
import { videoMimeType } from "@t3tools/shared/video";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ReviewCommentCard, useReviewCommentColors } from "../features/review/ReviewCommentCard";
import { reviewCommentRangeText } from "../features/review/reviewCommentSelection";
import {
  composerAttachmentInlineUri,
  isFileBackedComposerAttachment,
  type DraftComposerAttachment,
} from "../lib/composerImages";
import { contextImageGallery } from "../lib/contextImageGallery";
import { tryOpenExternalUrl } from "../lib/openExternalUrl";
import { FilePreviewModal, type FilePreviewSource } from "./ui/FilePreviewModal";
import { VideoPreviewModal } from "./ui/VideoPreviewModal";
import { ComposerContextAttachment } from "./ComposerContextAttachment";
import { AppText as Text } from "./ui/AppText";
import { Sheet } from "./ui/Sheet";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { getMobileTerminalTheme } from "../features/terminal/terminalTheme";

function ContextField(props: {
  label: string;
  value: string | null | undefined;
  code?: boolean;
  language?: "html" | "css";
}) {
  if (!props.value) return null;
  return (
    <View className="gap-1">
      <Text className="text-xs text-foreground-muted">{props.label}</Text>
      {props.code && props.language ? (
        <View
          className="overflow-hidden rounded-xl border border-border"
          style={{ height: Math.min(260, Math.max(100, props.value.split("\n").length * 22 + 36)) }}
        >
          <SourceFileSurface
            embedded
            contents={props.value}
            path={props.language === "html" ? "element.html" : "styles.css"}
          />
        </View>
      ) : (
        <Text
          selectable
          className={props.code ? "font-mono text-sm text-foreground" : "text-base text-foreground"}
        >
          {props.value}
        </Text>
      )}
    </View>
  );
}

// FilePreviewSession reads a new source for the same file after its viewer closed as a re-tap and
// presents it again, so a source rebuilt on each render must stay the one the preview opened with.
function OpenedFilePreview(props: {
  readonly source: FilePreviewSource;
  readonly onRequestClose: () => void;
}) {
  const [source] = useState(props.source);
  return <FilePreviewModal source={source} onRequestClose={props.onRequestClose} />;
}

function ContextSource(props: { source: ElementContextSource | null }) {
  const gt = useGT();
  const source = props.source;
  if (!source) return null;
  const location = source.fileName
    ? `${source.fileName}${source.lineNumber !== null ? `:${source.lineNumber}${source.columnNumber !== null ? `:${source.columnNumber}` : ""}` : ""}`
    : null;
  return (
    <ContextField
      label={gt({ context: "where an element is defined in source code" })`Source`}
      value={[source.functionName, location].filter(Boolean).join("\n")}
      code
    />
  );
}

const isIssueTrackerKind = Schema.is(IssueTrackerKind);

/** One shape for both record kinds; `linear-issue` is what launches wrote before other trackers. */
function issueSnapshotView(record: IssueLaunchContextRecord) {
  if (record.kind === "issue") {
    return {
      trackerName: record.trackerName,
      displayKey: record.displayKey,
      crumbs: record.containers.map((container) => container.name),
      subIssues: record.subIssues ?? [],
      blockedBy: record.blockedBy ?? [],
    };
  }
  const related = (
    entries: ReadonlyArray<{ readonly identifier: string; readonly title: string }>,
  ) => entries.map((entry) => ({ displayKey: entry.identifier, title: entry.title }));
  return {
    trackerName: issueTrackerName("linear"),
    displayKey: record.identifier,
    crumbs: [record.teamName, record.projectName, record.milestoneName].filter(
      (part): part is string => part !== null && part.length > 0,
    ),
    subIssues: related(record.subIssues),
    blockedBy: related(record.blockedBy ?? []),
  };
}

function IssueSnapshot(props: { readonly record: IssueLaunchContextRecord }) {
  const { record } = props;
  const gt = useGT();
  const messages = useMessages();
  const view = issueSnapshotView(record);
  const meta = [record.stateName, record.priorityLabel, record.assigneeName].filter(
    (part): part is string => part !== null && part.length > 0,
  );
  const description = record.description.trim();
  const excerpt = description.slice(0, 600);
  // Only a generic record can lack these: the tracker does not report them.
  const gapNote =
    record.kind === "issue" && isIssueTrackerKind(record.tracker)
      ? issueLaunchGapNote(
          {
            tracker: record.tracker,
            subIssues: record.subIssues === undefined ? undefined : [],
            blockedBy: record.blockedBy === undefined ? undefined : [],
          },
          messages,
        )
      : null;
  const tracker = view.trackerName;
  return (
    <View className="gap-4">
      <ContextField label={view.crumbs.join(" › ")} value={`${view.displayKey} ${record.title}`} />
      <ContextField
        label={gt({ context: "issue workflow state" })`Status`}
        value={meta.join(" · ")}
      />
      <ContextField
        label={gt({ context: "issue labels" })`Labels`}
        value={record.labels.join(", ")}
      />
      <ContextField
        label={gt`Description`}
        value={excerpt.length < description.length ? `${excerpt}…` : excerpt}
      />
      {view.subIssues.length > 0 ? (
        <ContextField
          label={gt`Sub-issues (${{ count: view.subIssues.length }})`}
          value={view.subIssues
            .slice(0, 5)
            .map((sub) => `${sub.displayKey} ${sub.title}`)
            .concat(
              view.subIssues.length > 5
                ? [gt`and ${{ count: view.subIssues.length - 5 }} more`]
                : [],
            )
            .join("\n")}
        />
      ) : null}
      {view.blockedBy.length > 0 ? (
        <ContextField
          label={gt`Blocked by`}
          value={view.blockedBy
            .map((blocker) => `${blocker.displayKey} ${blocker.title}`)
            .join("\n")}
        />
      ) : null}
      {record.comments.length > 0 ? (
        <ContextField
          label={gt`Comments (${{ count: record.comments.length }})`}
          value={record.comments
            .slice(-2)
            .map(
              (comment) =>
                `${comment.author ?? gt({ context: "comment author" })`Unknown`}: ${comment.body.trim().slice(0, 200)}`,
            )
            .join("\n")}
        />
      ) : null}
      {gapNote !== null ? <Text className="text-xs text-foreground-muted">{gapNote}</Text> : null}
      <Text className="text-xs text-foreground-muted">
        <T>
          Snapshot taken when attached; later edits in <Var>{tracker}</Var> are not included.
        </T>
      </Text>
      {/^https?:\/\//i.test(record.url) ? (
        <Button
          label={gt`Open in ${{ tracker }}`}
          tone="secondary"
          onPress={() => void tryOpenExternalUrl(record.url, "markdown-link")}
          fullWidth
        />
      ) : null}
    </View>
  );
}

export function ComposerContextSheet(props: {
  readonly label: string;
  readonly record: ComposerContextRecord | undefined;
  readonly onClose: () => void;
  readonly onRemove?: () => void;
  readonly onOpenAttachment?: () => void;
  readonly onOpenPullRequest?: () => void;
  readonly skillDescription?: string;
  readonly onOpenSkill?: () => void;
  readonly onOpenThread?: (thread: ScopedThreadRef) => void;
  readonly environmentId?: EnvironmentId;
  readonly projectId?: ProjectId;
  readonly records?: ReadonlyArray<ComposerContextRecord>;
  readonly attachments?: ReadonlyArray<DraftComposerAttachment>;
}) {
  const openPullRequest = useOpenPullRequest({
    context:
      props.environmentId && props.projectId
        ? { environmentId: props.environmentId, projectId: props.projectId }
        : undefined,
  });
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const reviewColors = useReviewCommentColors();
  const insets = useSafeAreaInsets();
  const { themeId, themeAppearance } = useAppearancePreferences();
  const terminalTheme = getMobileTerminalTheme(themeId, themeAppearance);
  const record = props.record;
  const localAttachment =
    record && "attachmentId" in record
      ? props.attachments?.find((entry) => entry.id === record.attachmentId)
      : undefined;
  const localFile =
    localAttachment && isFileBackedComposerAttachment(localAttachment)
      ? localAttachment
      : undefined;
  if (record && !("payload" in record) && (record.kind === "image" || record.kind === "file")) {
    const mimeType = videoMimeType(record) ?? record.mimeType;
    const previewKind = filePreviewKind(record, { richDocuments: false });
    const resource = {
      _tag: "attachment" as const,
      attachmentId: record.attachmentId,
      fileName: record.name,
      mimeType,
    };
    const remoteSource = props.environmentId
      ? { environmentId: props.environmentId, resource }
      : null;
    if (videoMimeType(record)) {
      if (localFile?.type === "file") {
        return (
          <VideoPreviewModal
            source={{ type: "local", attachment: localFile }}
            onRequestClose={props.onClose}
          />
        );
      }
      if (remoteSource && !localFile) {
        return (
          <VideoPreviewModal
            source={{
              type: "media",
              name: record.name,
              mimeType,
              ...remoteSource,
              actionsSource: { name: record.name, mimeType, ...remoteSource },
            }}
            onRequestClose={props.onClose}
          />
        );
      }
    } else if (record.kind === "image" || previewKind === "image" || previewKind === "pdf") {
      const inlineUri = composerAttachmentInlineUri(localAttachment);
      const source = localFile
        ? { attachment: localFile }
        : inlineUri
          ? { uri: inlineUri }
          : remoteSource;
      if (source) {
        return (
          <OpenedFilePreview
            key={record.contextId}
            source={{
              kind: record.kind === "image" || previewKind === "image" ? "image" : "pdf",
              name: record.name,
              ...source,
              gallery: contextImageGallery(
                props.records ?? [],
                props.attachments ?? [],
                props.environmentId,
              ),
              actionsSource: { name: record.name, mimeType, ...source },
            }}
            onRequestClose={props.onClose}
          />
        );
      }
    }
  }
  const attachmentRecord =
    record && "attachmentId" in record
      ? record
      : record?.kind === "preview-annotation" && "screenshotContextId" in record
        ? props.records?.find(
            (entry) => entry.contextId === record.screenshotContextId && "attachmentId" in entry,
          )
        : undefined;
  const pullRequestUrl =
    record?.kind === "review-comment" && "pullRequest" in record
      ? record.pullRequest?.url
      : undefined;
  const term = changeRequestTermKind(
    (
      (pullRequestUrl ? sourceControlClients.findByChangeRequestUrl(pullRequestUrl) : undefined) ??
      sourceControlClients.get(undefined)
    ).changeRequest,
  );
  const terminal = record?.kind === "terminal" && !("payload" in record) ? record : null;
  return (
    <Sheet title={terminal?.terminalLabel ?? props.label} onClose={props.onClose}>
      <ScrollView
        nestedScrollEnabled
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          gap: 16,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        {terminal ? (
          <Text className="text-sm text-foreground-muted">
            <T>
              Lines <Var>{terminal.lineStart}</Var>–<Var>{terminal.lineEnd}</Var>
            </T>
          </Text>
        ) : null}
        {!record ? (
          <Text className="text-foreground">
            <T>
              Context unavailable. The reference was copied without its payload. Copy it again from
              the original message or remove it.
            </T>
          </Text>
        ) : "payload" in record ? (
          <Text className="text-foreground">
            <T>
              This context type is not supported by this version of the app. Its payload will be
              preserved when sent.
            </T>
          </Text>
        ) : (
          <>
            {record.kind === "terminal" ? (
              <View
                className="overflow-hidden rounded-xl"
                style={{ backgroundColor: terminalTheme.background }}
              >
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator
                  contentContainerStyle={{ padding: 12 }}
                >
                  <Text
                    selectable
                    className="font-mono text-sm text-foreground"
                    style={{
                      fontSize: 13,
                      lineHeight: 20,
                      color: terminalTheme.foreground,
                    }}
                  >
                    {record.text}
                  </Text>
                </ScrollView>
              </View>
            ) : null}
            {record.kind === "review-comment" ? (
              <>
                {record.pullRequest ? (
                  <ContextField
                    label={`#${record.pullRequest.number} · ${
                      record.pullRequest.isDraft
                        ? gt({ context: "pull request state" })`draft`
                        : record.pullRequest.state === "open"
                          ? gt({ context: "pull request state" })`open`
                          : record.pullRequest.state === "closed"
                            ? gt({ context: "pull request state" })`closed`
                            : gt({ context: "pull request state" })`merged`
                    }`}
                    value={`${record.pullRequest.title}\n${record.pullRequest.headBranch} → ${record.pullRequest.baseBranch}`}
                  />
                ) : null}
                {!record.sectionId.startsWith("pull-request:") ? (
                  <>
                    <ReviewCommentCard
                      comment={{
                        ...record,
                        id: record.contextId,
                        rangeLabel: reviewCommentRangeText(record.rangeLabel, messages),
                      }}
                      colors={reviewColors}
                    />
                  </>
                ) : null}
              </>
            ) : null}
            {record.kind === "preview-annotation" ? (
              <>
                <ContextField
                  label={gt({ context: "web page" })`Page`}
                  value={record.pageTitle ?? record.pageUrl}
                />
                <ContextField label={gt`URL`} value={record.pageUrl} />
                <ContextField label={gt({ context: "noun" })`Comment`} value={record.comment} />
                <ContextField
                  label={gt({ context: "selected part of a web page" })`Selection`}
                  value={record.targetSummary}
                />
                <ContextField
                  label={gt`Requested changes`}
                  value={record.styleChanges.join("\n")}
                />
                {record.elements?.map(
                  (element, index) => (
                    /* oxlint-disable react/no-array-index-key -- Captured DOM elements are a fixed snapshot without persistent element IDs. */ <View
                      key={`${element.selector ?? element.tagName}:${index}`}
                      className="gap-3"
                    >
                      <ContextField
                        label={gt({ context: "HTML element on a web page" })`Element`}
                        value={element.componentName ?? element.tagName}
                      />
                      <ContextField
                        label={gt({ context: "CSS selector" })`Selector`}
                        value={element.selector}
                        code
                      />
                      <ContextSource source={element.source} />
                      <ContextField
                        label={gt`HTML`}
                        value={element.htmlPreview}
                        code
                        language="html"
                      />
                      <ContextField
                        label={gt({ context: "CSS styles" })`Styles`}
                        value={element.styles}
                        code
                        language="css"
                      />
                    </View>
                  ) /* oxlint-enable react/no-array-index-key */,
                )}
              </>
            ) : null}
            {record.kind === "element" ? (
              <>
                <ContextField label={gt({ context: "web page" })`Page`} value={record.pageUrl} />
                <ContextField
                  label={gt({ context: "HTML element on a web page" })`Element`}
                  value={record.componentName ?? record.tagName}
                />
                <ContextField
                  label={gt({ context: "CSS selector" })`Selector`}
                  value={record.selector}
                  code
                />
                <ContextSource source={record.source} />
                <ContextField label={gt`HTML`} value={record.htmlPreview} code language="html" />
                <ContextField
                  label={gt({ context: "CSS styles" })`Styles`}
                  value={record.styles}
                  code
                  language="css"
                />
              </>
            ) : null}
            {record.kind === "image" ? (
              <ContextField
                label={gt({ context: "noun" })`File`}
                value={`${record.mimeType} · ${formatAttachmentSize(record.sizeBytes, messages, locale)}`}
              />
            ) : null}
            {record.kind === "mention" ? (
              <ContextField label={gt({ context: "file path" })`Path`} value={record.path} code />
            ) : null}
            {record.kind === "thread" ? (
              <View className="gap-3">
                <ContextField label={gt({ context: "noun" })`Thread`} value={record.title} />
                {props.onOpenThread ? (
                  <Button
                    label={gt`Open thread`}
                    tone="secondary"
                    onPress={() =>
                      props.onOpenThread?.({
                        environmentId: record.environmentId,
                        threadId: record.threadId,
                      })
                    }
                    fullWidth
                  />
                ) : null}
              </View>
            ) : null}
            {record.kind === "linear-issue" || record.kind === "issue" ? (
              <IssueSnapshot record={record} />
            ) : null}
            {record.kind === "environment" ? (
              <ContextField label={gt({ context: "computer" })`Machine`} value={record.label} />
            ) : null}
            {record.kind === "skill" ? (
              <View className="gap-3">
                <ContextField label={gt({ context: "agent skill" })`Skill`} value={record.name} />
                <ContextField
                  label={gt`Description`}
                  value={props.skillDescription ?? gt`No description is available for this skill.`}
                />
                {props.onOpenSkill ? (
                  <Button
                    label={gt`View instructions`}
                    tone="secondary"
                    onPress={props.onOpenSkill}
                    fullWidth
                  />
                ) : null}
              </View>
            ) : null}
          </>
        )}
        {attachmentRecord && "attachmentId" in attachmentRecord ? (
          <ComposerContextAttachment
            key={JSON.stringify([
              props.environmentId,
              attachmentRecord.attachmentId,
              props.attachments?.find((entry) => entry.id === attachmentRecord.attachmentId)
                ?.fileUri,
            ])}
            record={attachmentRecord}
            environmentId={props.environmentId}
            attachment={props.attachments?.find(
              (entry) => entry.id === attachmentRecord.attachmentId,
            )}
          />
        ) : null}
        {pullRequestUrl && /^https?:\/\//i.test(pullRequestUrl) ? (
          <Pressable
            accessibilityRole="link"
            onPress={() => {
              props.onClose();
              void openPullRequest(pullRequestUrl).catch(() =>
                Dialog.alert(
                  gt`Could not open ${select(
                    { term },
                    {
                      mr: "merge request",
                      cr: "change request",
                      other: "pull request",
                    },
                  )}`,
                  gt`Try again when connected.`,
                ),
              );
            }}
            className="rounded-xl bg-subtle p-4"
          >
            <Text className="text-foreground">
              {gt`Open ${select(
                { term },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )}`}
            </Text>
          </Pressable>
        ) : null}
        {props.onOpenAttachment ? (
          <Button
            label={gt`Open attachment`}
            tone="secondary"
            onPress={props.onOpenAttachment}
            fullWidth
          />
        ) : null}
        {props.onOpenPullRequest && !pullRequestUrl ? (
          <Button
            label={gt`Open ${select(
              { term },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )}`}
            tone="secondary"
            onPress={props.onOpenPullRequest}
            fullWidth
          />
        ) : null}
        {props.onRemove ? (
          <Button
            label={gt`Remove from draft`}
            tone="secondary"
            onPress={props.onRemove}
            fullWidth
          />
        ) : null}
      </ScrollView>
    </Sheet>
  );
}
