import type { SharedArtifact } from "@t3tools/contracts/sharedArtifact";
import { artifactKind } from "@t3tools/shared/artifacts";
import { T, useGT, Var } from "gt-react";
import { CloudOffIcon, DownloadIcon, UnlinkIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { ARTIFACT_KIND_ICONS } from "../artifactPresentation";
import { linkCredential, openSharedArtifact } from "./openSharedArtifact";
import { SharedFile } from "./SharedFile";

// Plain elements throughout: the app's own components would bring its state along.
const BUTTON =
  "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border bg-background px-3 text-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

type Visit =
  | { readonly step: "opening"; readonly shared: SharedArtifact | null; readonly progress: number }
  | { readonly step: "open"; readonly shared: SharedArtifact; readonly file: File }
  | { readonly step: "closed" }
  | { readonly step: "unreachable" };

/** What a share link opens: one file, its name, and a way to keep it. */
export function SharedArtifactPage() {
  const [credential] = useState(linkCredential);
  const [attempt, setAttempt] = useState(0);
  return (
    <SharedVisit
      key={attempt}
      credential={credential}
      onRetry={() => setAttempt((value) => value + 1)}
    />
  );
}

function SharedVisit({
  credential,
  onRetry,
}: {
  readonly credential: string;
  readonly onRetry: () => void;
}) {
  const [visit, setVisit] = useState<Visit>({ step: "opening", shared: null, progress: 0 });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- downloads the shared file and aborts the request on cleanup
  useEffect(() => {
    const controller = new AbortController();
    const show = (next: Visit) => {
      if (!controller.signal.aborted) setVisit(next);
    };
    let details: SharedArtifact | null = null;
    openSharedArtifact(credential, {
      signal: controller.signal,
      onDetails: (shared) => {
        details = shared;
        document.title = shared.title;
        show({ step: "opening", shared, progress: 0 });
      },
      onProgress: (progress) => show({ step: "opening", shared: details, progress }),
    }).then(
      (opened) => show(opened === null ? { step: "closed" } : { step: "open", ...opened }),
      () => show({ step: "unreachable" }),
    );
    return () => controller.abort();
  }, [credential]);

  switch (visit.step) {
    case "closed":
      return (
        <Notice
          icon={<UnlinkIcon aria-hidden />}
          title={<T>This link doesn't work anymore</T>}
          detail={
            <T>It expired or was turned off. Ask the person who sent it to you for a new one.</T>
          }
        />
      );
    case "unreachable":
      return (
        <Notice
          icon={<CloudOffIcon aria-hidden />}
          title={<T>This file can't be reached right now</T>}
          detail={<T>The computer it is shared from may be off or asleep. Try again in a while.</T>}
        >
          <button type="button" className={BUTTON} onClick={onRetry}>
            <T>Try again</T>
          </button>
        </Notice>
      );
    case "opening":
      return (
        <main className="flex h-dvh flex-col items-center justify-center gap-3 bg-background px-6 text-center text-sm text-muted-foreground">
          {visit.shared === null ? null : (
            <>
              <p>
                <T>
                  Opening <Var>{visit.shared.title}</Var>
                </T>
              </p>
              <span className="h-1 w-48 overflow-hidden rounded-full bg-muted">
                <span
                  className="block h-full rounded-full bg-foreground/60"
                  style={{ width: `${Math.round(visit.progress * 100)}%` }}
                />
              </span>
            </>
          )}
        </main>
      );
    case "open":
      return (
        <main className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
          <SharedHeader shared={visit.shared} file={visit.file} />
          <SharedFile shared={visit.shared} file={visit.file} />
        </main>
      );
  }
}

function SharedHeader({ shared, file }: { readonly shared: SharedArtifact; readonly file: File }) {
  const gt = useGT();
  const Icon = ARTIFACT_KIND_ICONS[artifactKind(shared)];
  const until = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(
    new Date(shared.expiresAt),
  );
  const download = () => {
    const url = URL.createObjectURL(file);
    // Scheduled before the click so the URL is revoked even if the click throws.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = shared.fileName;
    anchor.click();
  };
  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b px-4">
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <h1 className="min-w-0 flex-1 truncate text-sm font-medium" dir="auto">
        {shared.title}
      </h1>
      <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
        {gt`Available until ${{ date: until }}`}
      </span>
      <button type="button" className={BUTTON} onClick={download}>
        <DownloadIcon aria-hidden className="size-4" />
        <T context="button, saves the shared file">Download</T>
      </button>
    </header>
  );
}

function Notice(props: {
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly detail: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <main className="flex h-dvh flex-col items-center justify-center gap-3 bg-background px-6 text-center text-foreground">
      <span className="flex size-10 items-center justify-center rounded-xl border text-muted-foreground [&_svg]:size-5">
        {props.icon}
      </span>
      <h1 className="text-base font-medium">{props.title}</h1>
      <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">{props.detail}</p>
      {props.children}
    </main>
  );
}
