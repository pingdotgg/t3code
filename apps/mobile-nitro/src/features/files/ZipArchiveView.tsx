import {
  downloadError,
  downloadWithRetry,
  filePreviewResponseSize,
  readFilePreviewSize,
} from "@t3tools/client-runtime/file-preview";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ARCHIVE_ENTRY_MAX_BYTES,
  ARCHIVE_MAX_BYTES,
  boundedZip,
} from "@t3tools/client-runtime/zip/bounded-zip";
import { isZipError } from "@t3tools/client-runtime/zip/error";
import { zipErrorText } from "@t3tools/client-runtime/zip/error-messages";
import {
  buildZipTree,
  flattenZipTree,
  zipFolderLabel,
  type ZipEntry,
} from "@t3tools/client-runtime/zip/tree";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import {
  decodeFilePreviewText,
  filePreviewKind,
  hostPreviewMimeTypeFromExtension,
} from "@t3tools/shared/filePreview";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { useUnloadedAssetUrl } from "../../state/assets.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { ImageGalleryView } from "../../ui/ImageGalleryView.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useListBottomPadding, useUnadjustedBottomInset } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { shareFile, shareUrl } from "../../ui/uikit.ts";
import { useOpenDocumentLink } from "../browser/openLocalPreview.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { DelimitedFilePreview } from "./DelimitedFilePreview.tsx";
import { openElsewhereHint } from "./FilePreviews.tsx";
import { FilePasswordPrompt } from "./FilePasswordPrompt.tsx";
import { SourceView } from "./SourceView.tsx";
import { SvgFilePreview } from "./SvgFilePreview.tsx";
import { zipDownloadTimeLeft } from "./zipFile.ts";

function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += alphabet[(triple >> 18) & 63];
    out += alphabet[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? alphabet[(triple >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? alphabet[triple & 63] : "=";
  }
  return out;
}

interface ZipArchive {
  readonly entries: ReadonlyArray<ZipEntry>;
  readonly fileCount: number;
}

type ArchiveState =
  | {
      readonly status: "loading";
      readonly receivedBytes: number;
      readonly totalBytes?: number;
      readonly timeLeft: string | null;
    }
  | { readonly status: "locked"; readonly bytes: ArrayBuffer; readonly incorrect: boolean }
  | { readonly status: "ready"; readonly archive: ZipArchive }
  | {
      readonly status: "failed";
      readonly title: string;
      readonly detail: string;
      readonly retry: boolean;
      readonly canLoadAnyway?: boolean;
      readonly sizeBytes?: number | undefined;
    };

async function openArchive(
  bytes: ArrayBuffer,
  signal: AbortSignal,
  password?: string,
): Promise<ArchiveState> {
  try {
    const files = await boundedZip(bytes, ARCHIVE_MAX_BYTES, {
      password,
      signal,
      maxFileBytes: Infinity,
      totalLimit: Math.max(ARCHIVE_MAX_BYTES, bytes.byteLength),
    });
    const entries = [...files].map(([path, file]): ZipEntry => {
      const name = path.split("/").findLast(Boolean) ?? path;
      const dot = name.lastIndexOf(".");
      return {
        path,
        name,
        isDirectory: file.directory,
        sizeBytes: file.bytes.byteLength,
        mimeType:
          (dot > 0 ? hostPreviewMimeTypeFromExtension(name.slice(dot).toLowerCase()) : null) ??
          "application/octet-stream",
        bytes: file.bytes,
      };
    });
    return {
      status: "ready",
      archive: {
        entries,
        fileCount: entries.filter((entry) => !entry.isDirectory).length,
      },
    };
  } catch (cause) {
    if (
      isZipError(cause) &&
      (cause.code === "password-required" || cause.code === "password-incorrect")
    ) {
      return { status: "locked", bytes, incorrect: cause.code === "password-incorrect" };
    }
    return {
      status: "failed",
      title: mNow(msg("Couldn't browse this ZIP")),
      detail:
        cause instanceof Error
          ? mNow(
              msg`${{ error: isZipError(cause) ? zipErrorText(cause.code, mNow) : cause.message }} Save the ZIP to open it in another app.`,
            )
          : mNow(msg("It may be incomplete or damaged. Save the ZIP to open it in another app.")),
      retry: false,
    };
  }
}

/** apps/mobile's ZipArchiveView: downloads, unlocks, searches, and previews entries inside a ZIP archive. */
export function ZipArchiveView(props: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly url: string | null;
  readonly sizeBytes?: number;
}) {
  const [revision, setRevision] = useState(0);
  const [loadAnyway, setLoadAnyway] = useState(false);
  const file = useUnloadedAssetUrl(props.url);
  return (
    <ZipArchiveSession
      key={`${file.url ?? ""}:${revision}:${loadAnyway}`}
      environmentId={props.environmentId}
      name={props.name}
      url={file.url}
      onLoad={() => file.setLoaded(true)}
      {...(props.sizeBytes === undefined ? {} : { sizeBytes: props.sizeBytes })}
      limit={loadAnyway ? Infinity : ARCHIVE_MAX_BYTES}
      onLoadAnyway={() => setLoadAnyway(true)}
      onRetry={() => setRevision((value) => value + 1)}
    />
  );
}

function ZipArchiveSession(props: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly url: string | null;
  readonly sizeBytes?: number;
  readonly limit: number;
  readonly onLoad: () => void;
  readonly onLoadAnyway: () => void;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const sizeBytes = props.sizeBytes ?? 0;
  const listBottomPadding = useListBottomPadding(28);
  const [state, setState] = useState<ArchiveState>({
    status: "loading",
    receivedBytes: 0,
    timeLeft: null,
  });
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedEntry, setSelectedEntry] = useState<ZipEntry | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const handleLoad = useEffectEvent(props.onLoad);

  useEffect(() => {
    const url = props.url;
    if (!url) return;
    const abort = new AbortController();
    controllerRef.current = abort;
    const load = async () => {
      const startedAt = Date.now();
      const tooLarge = (sizeBytes?: number) => ({
        status: "failed" as const,
        title: mNow(msg("This file is too large to preview.")),
        detail: "",
        retry: false,
        canLoadAnyway: props.limit !== Infinity,
        sizeBytes,
      });
      if (sizeBytes > props.limit) return tooLarge(sizeBytes);
      const response = await fetch(url, { signal: abort.signal });
      const headerSize = filePreviewResponseSize(response);
      const knownSize = headerSize ?? (sizeBytes > 0 ? sizeBytes : undefined);
      if (response.status === 413 || (headerSize ?? 0) > props.limit) {
        void response.body?.cancel().catch(() => undefined);
        return tooLarge(knownSize);
      }
      if (!response.ok)
        throw downloadError(
          response,
          new Error(`The ZIP download failed with ${response.status}.`),
        );
      const totalBytes = knownSize ?? 0;
      let buffer: ArrayBuffer;
      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            received += value.byteLength;
            if (received > props.limit) return tooLarge();
            chunks.push(value);
            setState({
              status: "loading",
              receivedBytes: received,
              totalBytes,
              timeLeft: zipDownloadTimeLeft(
                {
                  receivedBytes: received,
                  totalBytes,
                  elapsedMs: Date.now() - startedAt,
                },
                mNow,
              ),
            });
          }
        } finally {
          void reader.cancel().catch(() => {});
        }
        const merged = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        buffer = merged.buffer;
      } else {
        buffer = await response.arrayBuffer();
        if (buffer.byteLength > props.limit) return tooLarge(buffer.byteLength);
      }
      abort.signal.throwIfAborted();
      if (buffer.byteLength < (knownSize ?? 0)) throw new Error("The ZIP download was cut.");
      return openArchive(buffer, abort.signal);
    };
    void downloadWithRetry(load, { signal: abort.signal })
      .then((next) => {
        if (abort.signal.aborted) return;
        setState(next);
        if (next.status !== "failed") handleLoad();
        if (next.status === "failed" && next.canLoadAnyway && next.sizeBytes === undefined) {
          void readFilePreviewSize(url, abort.signal).then((size) => {
            if (!abort.signal.aborted && size !== undefined) setState({ ...next, sizeBytes: size });
          });
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) {
          setState({
            status: "failed",
            title: mNow(msg("Couldn't download this ZIP")),
            detail: mNow(msg("Check the connection to this environment and try again.")),
            retry: true,
          });
        }
      });
    return () => abort.abort();
  }, [props.url, sizeBytes, props.limit]);

  if (selectedEntry !== null) {
    return (
      <ZipEntryPreview
        environmentId={props.environmentId}
        archiveName={props.name}
        entry={selectedEntry}
        onBack={() => setSelectedEntry(null)}
      />
    );
  }

  if (state.status === "loading") {
    const totalBytes = state.totalBytes ?? sizeBytes;
    const fraction = totalBytes > 0 ? Math.min(1, state.receivedBytes / totalBytes) : 0;
    return (
      <View
        layout={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          gap: 14,
          paddingLeft: 32,
          paddingRight: 32,
        }}
      >
        <ActivityIndicator />
        <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
          {state.receivedBytes > 0
            ? totalBytes > 0
              ? `${formatAttachmentSize(state.receivedBytes, m, locale)} / ${formatAttachmentSize(totalBytes, m, locale)}`
              : formatAttachmentSize(state.receivedBytes, m, locale)
            : m(msg("Opening ZIP..."))}
        </Text>
        {totalBytes > 0 && state.receivedBytes > 0 ? (
          <View
            layout={{
              width: "100%",
              maxWidth: 260,
              height: 4,
              flexDirection: "row",
              overflow: "hidden",
            }}
            style={{ background: theme.subtle, cornerRadius: 2 }}
          >
            <View
              layout={{ flex: fraction }}
              style={{ background: theme.primary, cornerRadius: 2 }}
            />
            <View layout={{ flex: 1 - fraction }} />
          </View>
        ) : null}
        {state.timeLeft ? (
          <Text fontSize={12} color={theme.muted} textAlign="center">
            {state.timeLeft}
          </Text>
        ) : null}
        {state.receivedBytes > 0 ? (
          <Button
            label={m(msg("Cancel"))}
            tone="secondary"
            compact
            onPress={() => {
              controllerRef.current?.abort();
              setState({
                status: "failed",
                title: m(msg("Download cancelled")),
                detail: m(msg("The ZIP wasn't downloaded. Try again to list its files.")),
                retry: true,
              });
            }}
          />
        ) : null}
      </View>
    );
  }

  if (state.status === "locked") {
    return (
      <FilePasswordPrompt
        incorrect={state.incorrect}
        onSubmit={(password) => {
          const signal = controllerRef.current?.signal ?? new AbortController().signal;
          const bytes = state.bytes;
          setState({ status: "loading", receivedBytes: 0, timeLeft: null });
          void openArchive(bytes, signal, password).then((next) => {
            if (!signal.aborted) setState(next);
          });
        }}
      />
    );
  }

  if (state.status === "failed") {
    return (
      <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 16 }}>
        <ListMessage
          icon="archivebox"
          title={state.title}
          detail={
            state.sizeBytes === undefined
              ? state.detail
              : formatAttachmentSize(state.sizeBytes, m, locale)
          }
        />
        <View layout={{ flexDirection: "row", gap: 12 }}>
          {state.canLoadAnyway ? (
            <Button label={m(msg("Load anyway"))} tone="primary" onPress={props.onLoadAnyway} />
          ) : state.retry ? (
            <Button label={m(msg("Try again"))} tone="primary" onPress={props.onRetry} />
          ) : null}
          {props.url ? (
            <Button
              label={m(msg("Save ZIP"))}
              tone={state.retry || state.canLoadAnyway ? "secondary" : "primary"}
              onPress={() => shareUrl(props.url!)}
            />
          ) : null}
        </View>
      </View>
    );
  }

  const { archive } = state;
  const rows = flattenZipTree(buildZipTree(archive.entries), collapsed, query);
  const toggleFolder = (path: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  return (
    <ScrollPage lazy paddingBottom={listBottomPadding}>
      <View
        key="search"
        layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 8 }}
      >
        <View
          layout={{
            height: 38,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
          style={{ background: theme.subtle, cornerRadius: 10 }}
        >
          <Icon name="magnifyingglass" size={14} color={theme.iconMuted} />
          <TextInput
            defaultValue={query}
            placeholder={m(
              msg`${plural(
                { count: archive.fileCount },
                {
                  one: part`Filter ${{ count: archive.fileCount }} file`,
                  other: part`Filter ${{ count: archive.fileCount }} files`,
                },
              )}`,
            )}
            onTextChanged={(change) => setQuery(change.text)}
            layout={{ flex: 1, height: 36 }}
          />
        </View>
      </View>

      {rows.length === 0 ? (
        <ListMessage
          key="empty"
          icon="archivebox"
          title={
            query.trim()
              ? m(msg`No files match “${{ query: query.trim() }}”`)
              : m(msg("This ZIP is empty"))
          }
          detail={
            query.trim()
              ? m(msg("The filter checks file names and folder paths."))
              : m(msg("It has no files."))
          }
        />
      ) : (
        rows.map((row) => {
          const { node, depth } = row;
          const entry = node.entry;
          const isCollapsed = collapsed.has(node.path);
          const folder = entry ? null : zipFolderLabel(node.label);
          return (
            <Pressable
              key={`${entry ? "f" : "d"}:${node.path}`}
              onPress={() => (entry ? setSelectedEntry(entry) : toggleFolder(node.path))}
              layout={{
                minHeight: 44,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingLeft: 12 + depth * 18,
                paddingRight: 16,
                paddingTop: 8,
                paddingBottom: 8,
              }}
            >
              <View layout={{ width: 14, alignItems: "center" }}>
                {entry ? null : (
                  <Icon
                    name={isCollapsed ? "chevron.right" : "chevron.down"}
                    size={11}
                    color={theme.iconMuted}
                  />
                )}
              </View>
              <Icon
                name={entry ? fileIconName(node.path) : "folder"}
                size={16}
                color={theme.iconMuted}
              />
              <Text
                fontSize={14}
                color={theme.foreground}
                numberOfLines={1}
                iosRenderer="label"
                layout={{ flex: 1 }}
              >
                {folder ? `${folder.prefix}${folder.name}` : node.label}
              </Text>
              <Text fontSize={12} color={theme.muted}>
                {entry
                  ? formatAttachmentSize(entry.sizeBytes, m, locale)
                  : isCollapsed
                    ? m(
                        msg`${plural(
                          { count: node.fileCount },
                          {
                            one: part`${{ count: node.fileCount }} file`,
                            other: part`${{ count: node.fileCount }} files`,
                          },
                        )}`,
                      )
                    : ""}
              </Text>
            </Pressable>
          );
        })
      )}
    </ScrollPage>
  );
}

function ZipEntryPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly archiveName: string;
  readonly entry: ZipEntry;
  readonly onBack: () => void;
}) {
  const { entry } = props;
  const openLink = useOpenDocumentLink(props.environmentId);
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const markdownBottomPadding = useListBottomPadding(16);
  const imageBottomInset = useUnadjustedBottomInset();
  const [rendered, setRendered] = useState(true);
  const kind = filePreviewKind({ name: entry.name, mimeType: entry.mimeType });
  const isSvg = /\.svg$/i.test(entry.name) || entry.mimeType === "image/svg+xml";
  const isText = kind === "text" || kind === "markdown" || kind === "html" || isSvg;
  const tooBig = entry.sizeBytes > ARCHIVE_ENTRY_MAX_BYTES;
  const decoded = (() => {
    if (tooBig || !isText) return null;
    try {
      return decodeFilePreviewText(entry.bytes);
    } catch {
      return null;
    }
  })();
  const delimiter = filePreviewDelimiter({ name: entry.name, mimeType: entry.mimeType });
  const table =
    decoded && delimiter
      ? parseDelimitedPreview(decoded.text, delimiter, { inputComplete: !decoded.truncated })
      : null;
  const hasRenderedMode = kind === "markdown" || table !== null || isSvg;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 10,
          paddingBottom: 10,
        }}
        style={{ background: theme.groupedCard }}
      >
        <Button label={m(msg("Back"))} tone="text" compact onPress={props.onBack} />
        <View layout={{ flex: 1 }}>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
          >
            {entry.name}
          </Text>
          <Text fontSize={11} color={theme.muted} numberOfLines={1} iosRenderer="label">
            {`${props.archiveName} · ${formatAttachmentSize(entry.sizeBytes, m, locale)}`}
          </Text>
        </View>
        {hasRenderedMode ? (
          <Button
            label={
              rendered
                ? m(msg({ context: "file view mode, raw source text" })`Source`)
                : m(msg({ context: "file view mode" })`Preview`)
            }
            tone="secondary"
            compact
            onPress={() => setRendered((current) => !current)}
          />
        ) : null}
        <Button
          label={m(msg("Share"))}
          tone="secondary"
          compact
          onPress={() => void shareFile(entry.bytes, entry.name)}
        />
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.border }} />

      {tooBig ? (
        <ListMessage
          icon="doc"
          title={m(msg("Too large to browse here"))}
          detail={m(
            msg`Previews stop at ${{ size: formatAttachmentSize(ARCHIVE_ENTRY_MAX_BYTES, m, locale) }}. Save the file to open it in another app.`,
          )}
        />
      ) : kind === "image" && !isSvg ? (
        <View layout={{ flex: 1, paddingBottom: imageBottomInset }}>
          <ImageGalleryView
            urls={[`data:${entry.mimeType};base64,${bytesToBase64(entry.bytes)}`]}
            layout={{ flex: 1 }}
          />
        </View>
      ) : decoded !== null ? (
        isSvg && rendered ? (
          <SvgFilePreview svg={decoded.text} />
        ) : table !== null && rendered ? (
          <DelimitedFilePreview table={table} />
        ) : kind === "markdown" && rendered ? (
          <ScrollView layout={{ flex: 1 }}>
            <ScrollViewContent
              layout={{
                paddingTop: 16,
                paddingBottom: markdownBottomPadding,
                paddingLeft: 16,
                paddingRight: 16,
              }}
            >
              <Markdown text={decoded.text} onLinkPress={openLink} />
            </ScrollViewContent>
          </ScrollView>
        ) : (
          <SourceView
            path={entry.name}
            contents={decoded.text}
            wordWrap={false}
            {...(decoded.truncated
              ? { notice: m(msg("Preview limited to the first 1 MB of this file.")) }
              : {})}
          />
        )
      ) : (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12 }}>
          <ListMessage
            icon="doc"
            title={m(msg("Preview not available here"))}
            detail={openElsewhereHint(m)}
          />
          <View layout={{ flexDirection: "row", gap: 10 }}>
            <Button
              label={m(msg("Share"))}
              tone="primary"
              onPress={() => void shareFile(entry.bytes, entry.name)}
            />
            <Button
              label={m(msg("Copy path"))}
              tone="secondary"
              onPress={() => copyText(entry.path)}
            />
          </View>
        </View>
      )}
    </View>
  );
}
