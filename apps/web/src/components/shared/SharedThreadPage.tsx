import { SHARED_ITEM_LABELS } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { CabriCodeSharedThreadDetail } from "@t3tools/contracts/cabricodeCloud";
import { useLocation } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useEffect } from "react";

import { useCabriCodeAuth } from "~/cloud/cabricodeAuth";
import { readSharedThreadToken, sharedThreadAtom } from "~/cloud/cabricodeSharedThreads";
import { useClientSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";

export function SharedThreadPage({ snapshotId }: { readonly snapshotId: string }) {
  const gt = useGT();
  const hash = useLocation({ select: (location) => location.hash });
  const atom = sharedThreadAtom({ snapshotId, hash });
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const { status, user, openSignIn } = useCabriCodeAuth();

  if (AsyncResult.isSuccess(result)) return <SharedThread detail={result.value} />;
  if (!AsyncResult.isFailure(result) || result.waiting || status === "loading") {
    return <Notice title={gt`Loading the shared conversation`} description={gt`One moment.`} />;
  }
  const error = squashAtomCommandFailure(result);
  if ((error as { readonly _tag?: unknown } | null)?._tag !== "CabriCodeNotFoundError") {
    return (
      <Notice
        title={gt`Could not load the shared conversation`}
        description={gt`Could not reach the server. Check your connection, then try again.`}
      >
        <Button onClick={retry}>
          <T>Try again</T>
        </Button>
      </Notice>
    );
  }
  if (user === null && readSharedThreadToken(hash) === null) {
    return (
      <Notice
        title={gt`Sign in to read this conversation`}
        description={gt`It is shared with the members of an organization.`}
      >
        <Button onClick={() => void openSignIn()}>
          <T>Sign in</T>
        </Button>
      </Notice>
    );
  }
  return (
    <Notice
      title={gt`This shared conversation is not available`}
      description={gt`It expired, was revoked, or you do not have access to it.`}
    />
  );
}

function Notice({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  return (
    <StandalonePage>
      <StandalonePageHeader title={title} description={description} />
      {children ? <div className="mt-6">{children}</div> : null}
    </StandalonePage>
  );
}

function SharedThread({ detail }: { readonly detail: CabriCodeSharedThreadDetail }) {
  const m = useMessages();
  const { summary, content } = detail;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- names the browser tab, which React does not render
  useEffect(() => {
    const previous = document.title;
    document.title = summary.title;
    return () => {
      document.title = previous;
    };
  }, [summary.title]);
  return (
    <main className="h-full overflow-y-auto scrollbar-gutter-both bg-background text-foreground">
      <article className="mx-auto w-full max-w-3xl px-4 py-10 sm:px-6">
        <header className="space-y-1.5 border-b pb-5">
          <h1 className="text-xl leading-tight font-semibold [overflow-wrap:anywhere]">
            {summary.title}
          </h1>
          <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
            {[summary.projectTitle, content.repository, content.branch].filter(Boolean).join(" · ")}
          </p>
          <p className="text-xs text-muted-foreground">
            {summary.createdByName !== null ? (
              <T>
                Shared by <Var>{summary.createdByName}</Var> on{" "}
                <Var>{formatDateTimeTimestamp(summary.createdAt, timestampFormat)}</Var>
              </T>
            ) : (
              <T>
                Shared on <Var>{formatDateTimeTimestamp(summary.createdAt, timestampFormat)}</Var>
              </T>
            )}
            {summary.expiresAt !== null ? (
              <>
                {" · "}
                <T>
                  Expires <Var>{formatDateTimeTimestamp(summary.expiresAt, timestampFormat)}</Var>
                </T>
              </>
            ) : null}
          </p>
        </header>
        <ol className="mt-6 space-y-6">
          {content.items.map((item, index) => (
            <li
              // oxlint-disable-next-line react/no-array-index-key -- a fixed copy, never reordered
              key={index}
              className="[contain-intrinsic-size:auto_8rem] [content-visibility:auto]"
              data-shared-item={item.kind}
            >
              <h2 className="mb-1.5 text-xs font-medium text-muted-foreground">
                {m(SHARED_ITEM_LABELS[item.kind])}
              </h2>
              <div
                className={
                  item.kind === "user" || item.kind === "guest"
                    ? "rounded-2xl bg-message p-3 text-message-foreground"
                    : item.kind === "reasoning" || item.kind === "agent"
                      ? "text-muted-foreground"
                      : undefined
                }
              >
                <ChatMarkdown
                  text={item.text}
                  cwd={undefined}
                  parseRawHtml={false}
                  loadRemoteMedia={false}
                  headingLevelOffset={2}
                  lineBreaks={item.kind === "user" || item.kind === "guest"}
                />
              </div>
            </li>
          ))}
        </ol>
      </article>
    </main>
  );
}
