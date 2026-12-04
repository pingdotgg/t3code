import {
  LAN_GROUP_BROWSER_APP_PATH,
  LAN_GROUP_MEMBER_NAME_MAX_LENGTH,
  type LanGroupId,
} from "@t3tools/contracts";
import { ArrowRightIcon, NetworkIcon, ShieldCheckIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useId, useState, type FormEvent } from "react";

import { T3Wordmark } from "../../components/T3Wordmark";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { getLanGroupClient } from "../client/hooks";
import { isLanGroupMembershipError, parsePageInvite } from "./browserClient";
import { errorText } from "./feedback";
import { useLanGroupStream } from "./groupStreams";
import { LanGroupMentionNotifier } from "./LanGroupMentionNotifier";
import { LanGroupBreadcrumb } from "./LanGroupPage";
import { LanGroupNotice, LanGroupView } from "./LanGroupView";

const BROWSER_GROUP_KEY = "t3.lanGroup.browserGroupId";

/** The group this browser joined: from the address, else the last one it joined. */
function readBrowserGroupId(): LanGroupId | null {
  const fromUrl = new URLSearchParams(window.location.search).get("group");
  if (fromUrl) return fromUrl as LanGroupId;
  try {
    return localStorage.getItem(BROWSER_GROUP_KEY) as LanGroupId | null;
  } catch {
    return null;
  }
}

function openBrowserGroup(groupId: LanGroupId): void {
  try {
    localStorage.setItem(BROWSER_GROUP_KEY, groupId);
  } catch {}
  // Keep the rest of the query, such as the demo-data switch.
  const url = new URL(LAN_GROUP_BROWSER_APP_PATH, window.location.origin);
  for (const [key, value] of new URLSearchParams(window.location.search)) {
    url.searchParams.set(key, value);
  }
  url.searchParams.set("group", groupId);
  window.location.assign(url.toString());
}

function Wordmark() {
  return (
    <span className="inline-flex items-baseline gap-1 text-sm font-medium tracking-tight">
      <T3Wordmark aria-label="T3" className="h-[1cap] w-auto shrink-0" />
      {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
      <span className="text-muted-foreground">{"Code"}</span>
    </span>
  );
}

/** /lan-group/join: a browser member names themselves and joins with the link's invite code. */
export function LanGroupBrowserJoinPage() {
  const gt = useGT();
  const inputId = useId();
  // The code and fingerprint ride in the link's fragment, which never reaches a server log.
  const [invite] = useState(() => parsePageInvite(window.location.href));
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "" || submitting) return;
    setSubmitting(true);
    setError(null);
    const result = await getLanGroupClient()
      .join({ inviteUrl: window.location.href, name: trimmed })
      .then(
        (ref) => ref,
        (failure: unknown) => errorText(failure),
      );
    if (typeof result === "string") {
      setSubmitting(false);
      setError(result);
      return;
    }
    openBrowserGroup(result.groupId);
  };

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-background p-6 text-foreground">
      <div className="flex w-full max-w-sm flex-col gap-4 rounded-2xl border border-border bg-card p-6 shadow-xs">
        <div className="flex items-center gap-2">
          <Wordmark />
          <span className="ms-auto flex items-center gap-1.5 text-xs text-muted-foreground">
            <NetworkIcon aria-hidden className="size-3.5" />
            <T>LAN group</T>
          </span>
        </div>
        {invite === null ? (
          <div className="flex flex-col gap-1">
            <h1 className="text-lg font-semibold">
              <T>This invite link is incomplete</T>
            </h1>
            <p className="text-sm text-muted-foreground">
              <T>Ask the group owner to send the whole link again.</T>
            </p>
          </div>
        ) : (
          <form className="flex flex-col gap-3" onSubmit={submit}>
            <div className="flex flex-col gap-1">
              <h1 className="text-lg font-semibold">
                <T>Join a LAN group</T>
              </h1>
              <p className="text-sm text-muted-foreground">
                <T>Choose the name others in the group will see.</T>
              </p>
            </div>
            <label className="flex flex-col gap-1.5 text-sm font-medium" htmlFor={inputId}>
              {gt("Your name")}
              <Input
                id={inputId}
                autoFocus
                autoComplete="name"
                maxLength={LAN_GROUP_MEMBER_NAME_MAX_LENGTH}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            {error !== null ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
            <Button type="submit" disabled={submitting || name.trim() === ""}>
              <T context="button, joins a LAN group">Join group</T>
              <ArrowRightIcon />
            </Button>
          </form>
        )}
      </div>
      <p className="flex max-w-sm gap-2 text-xs leading-relaxed text-muted-foreground">
        <ShieldCheckIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <T>
          The first time a computer opens a group link, the browser shows a security warning. If the
          address came from the group owner, choose to continue to the site; each computer does this
          once. The connection is encrypted, but the browser cannot confirm who is on the other end.
        </T>
      </p>
    </main>
  );
}

function BrowserGroup({ groupId }: { readonly groupId: LanGroupId }) {
  const gt = useGT();
  const { view, error } = useLanGroupStream(groupId);
  // The group port no longer takes this browser's cookie: whatever was on screen is gone with it.
  if (isLanGroupMembershipError(error)) {
    return view.snapshot === null ? (
      <LanGroupNotice
        title={gt("This browser is not in the group")}
        detail={gt("Open the invite link from the group owner again to join.")}
      />
    ) : (
      <LanGroupNotice
        title={gt("You are no longer in this group")}
        detail={gt(
          "The group owner may have removed you. Ask them for a new invite link to come back.",
        )}
      />
    );
  }
  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <LanGroupBreadcrumb name={view.snapshot?.group.name ?? null} />
      </header>
      <LanGroupView groupId={groupId} view={view} surface="browser" />
      <LanGroupMentionNotifier groupIds={[groupId]} onOpen={() => window.focus()} />
    </>
  );
}

/** /lan-group/app: the group page for a browser member, without the app's private sidebar. */
export function LanGroupBrowserAppPage() {
  const gt = useGT();
  const [groupId] = useState(readBrowserGroupId);
  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      {groupId === null ? (
        <LanGroupNotice
          title={gt("Open your invite link to join a group")}
          detail={gt("The group owner sends it. It opens a page where you enter your name.")}
        />
      ) : (
        <BrowserGroup key={groupId} groupId={groupId} />
      )}
    </div>
  );
}
