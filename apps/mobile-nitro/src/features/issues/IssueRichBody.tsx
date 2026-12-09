import { useAtomValue } from "@effect/atom-react";
import { issueWebViewLiteral } from "@t3tools/client-runtime/issue-editor-web-view";
import type { IssueRichBlock } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { issues } from "../../state/forge.ts";
import { useTheme } from "../../ui/theme.ts";
import { WebView, type RunScript } from "../../ui/WebView.tsx";
import { issueTarget, type IssueParams } from "./issueAccess.ts";
import { issueRichBodyDocument } from "./issueRichBodyDocument.ts";

interface IssueRichBodyProps {
  readonly blocks: ReadonlyArray<IssueRichBlock>;
  readonly params: IssueParams;
  readonly commentId?: string;
}

function IssueAttachment({
  params,
  commentId,
  attachmentId,
  update,
}: {
  readonly params: IssueParams;
  readonly commentId: string | undefined;
  readonly attachmentId: string;
  readonly update: (attachmentId: string, uri: string | null) => void;
}) {
  const target = issueTarget(params);
  const image = useAtomValue(
    issues.image({
      ...target,
      input: {
        ...target.input,
        attachmentId,
        ...(commentId === undefined ? {} : { commentId }),
      },
    }),
  );
  const thumbnail = AsyncResult.getOrElse(image, () => null);
  const uri = thumbnail
    ? `data:${thumbnail.mimeType};base64,${thumbnail.base64}`
    : image._tag === "Initial"
      ? undefined
      : null;
  useEffect(() => {
    if (uri !== undefined) update(attachmentId, uri);
  }, [attachmentId, update, uri]);
  return null;
}

export function IssueRichBody({ blocks, params, commentId }: IssueRichBodyProps) {
  const m = useMessages();
  const details = m(msg`Details`);
  const image = m(msg`Image`);
  const loading = m(msg`Loading image…`);
  const unavailable = m(msg`Image unavailable`);
  const document = useMemo(
    () => issueRichBodyDocument(blocks, { details, image, loading, unavailable }, {}),
    [blocks, details, image, loading, unavailable],
  );
  return <IssueBodyView params={params} commentId={commentId} document={document} />;
}

function IssueBodyView({
  document,
  params,
  commentId,
}: {
  readonly document: ReturnType<typeof issueRichBodyDocument>;
  readonly params: IssueParams;
  readonly commentId: string | undefined;
}) {
  const theme = useTheme();
  const [height, setHeight] = useState(32);
  const [generation, setGeneration] = useState(0);
  const [requested, setRequested] = useState<{
    readonly document: ReturnType<typeof issueRichBodyDocument>;
    readonly ids: ReadonlySet<string>;
  } | null>(null);
  const run = useRef<RunScript | null>(null);
  const colors = {
    foreground: theme.foreground,
    muted: theme.muted,
    card: theme.groupedCard,
    line: theme.separator,
    link: theme.primary,
  };
  const colorScript = `window.t3IssueBody?.setColors(${issueWebViewLiteral(colors)}); true;`;
  useEffect(() => {
    run.current?.(colorScript);
  }, [colorScript]);
  const updateImage = useCallback(
    (id: string, uri: string | null) =>
      run.current?.(
        `window.t3IssueBody?.setImage(${issueWebViewLiteral(id)}, ${issueWebViewLiteral(uri)}); true;`,
      ),
    [],
  );
  return (
    <>
      <WebView
        key={generation}
        source={document.source}
        allowedURLs={["about:blank"]}
        ephemeral
        nested
        scrollEnabled={false}
        layout={{ height }}
        onAttach={(_post, script) => {
          run.current = script;
          return () => {
            if (run.current === script) run.current = null;
          };
        }}
        onLoadEnd={() => run.current?.(colorScript)}
        onTerminate={() => {
          setRequested(null);
          setGeneration((current) => current + 1);
        }}
        onMessage={(data) => {
          let message: unknown;
          try {
            message = JSON.parse(data);
          } catch {
            return;
          }
          if (typeof message !== "object" || message === null) return;
          if (
            "height" in message &&
            typeof message.height === "number" &&
            Number.isFinite(message.height)
          ) {
            setHeight(Math.max(1, Math.ceil(message.height)));
          } else if (
            "image" in message &&
            typeof message.image === "string" &&
            document.attachments.has(message.image)
          ) {
            const id = message.image;
            setRequested((previous) => {
              const ids = previous?.document === document ? previous.ids : undefined;
              return ids?.has(id) ? previous : { document, ids: new Set(ids).add(id) };
            });
          } else if ("link" in message && typeof message.link === "string") {
            const url = URL.parse(message.link);
            if (url && ["http:", "https:", "mailto:"].includes(url.protocol)) openUrl(url.href);
          }
        }}
      />
      {requested?.document === document
        ? Array.from(requested.ids, (id) => (
            <IssueAttachment
              key={id}
              params={params}
              commentId={commentId}
              attachmentId={id}
              update={updateImage}
            />
          ))
        : null}
    </>
  );
}
