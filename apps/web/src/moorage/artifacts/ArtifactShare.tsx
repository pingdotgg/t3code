/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  MOORAGE_ARTIFACT_SHARE_ROUTE,
  type MoorageArtifact,
} from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Option from "effect/Option";
import { CalendarIcon, CopyIcon, Link2Icon, Link2OffIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Calendar } from "~/components/ui/calendar";
import { Input } from "~/components/ui/input";
import { useNowMinute } from "~/hooks/useNowMinute";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "~/components/ui/popover";
import { toastManager } from "~/components/ui/toast";
import { readPreparedConnection, usePreparedConnection } from "~/state/session";
import { weekStartsOn } from "~/timestampFormat";
import { reasonOf, run } from "./change";
import { artifactsEnvironment } from "./data";

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** A link ends when the chosen day does, where the person is. */
const endOfDay = (day: Date) =>
  new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59, 59, 999);

const dayLabel = (at: Date) =>
  at.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

/** The address this app reaches the server at, so the link opens where the server can be reached. */
const linkOf = (environmentId: EnvironmentId, token: string) => {
  const connection = readPreparedConnection(environmentId);
  return connection
    ? resolveAssetUrl(connection.httpBaseUrl, `${MOORAGE_ARTIFACT_SHARE_ROUTE}/${token}`)
    : null;
};

/** A server this app reaches at a loopback address makes links that open on this computer only. */
const isOnlyHere = (httpBaseUrl: string) =>
  URL.canParse(httpBaseUrl) && isLoopbackHost(new URL(httpBaseUrl).hostname);

async function copy(link: string) {
  try {
    await navigator.clipboard.writeText(link);
    toastManager.add({ type: "success", title: "Link copied" });
  } catch {
    toastManager.add({ type: "error", title: "The link could not be copied" });
  }
}

/**
 * A link that opens this version for anyone who has it, without signing in, until the day it ends
 * or until it is switched off.
 */
export function ArtifactShare({
  environmentId,
  artifact,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
}) {
  const allowed = useAtomValue(artifactsEnvironment.share.permissionAtom(environmentId));
  const [open, setOpen] = useState(false);
  const [calendar, setCalendar] = useState(false);
  const [made, setMade] = useState<{ readonly number: number; readonly link: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState<Date | null>(null);
  const now = useNowMinute();
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const onlyHere = connection !== null && isOnlyHere(connection.httpBaseUrl);
  const { share } = artifact;
  if (
    share === undefined ||
    artifact.file === null ||
    artifact.kind === "website" ||
    artifact.removedAt !== null ||
    !allowed
  )
    return null;

  const until = share === null ? null : new Date(share.until);
  const link = share !== null && made?.number === artifact.number ? made.link : null;
  // The minute tick is UTC without its zone mark.
  const today = new Date(`${now}Z`);
  const end = until ?? chosen ?? endOfDay(new Date(today.getTime() + WEEK));

  const ask = async (day: Date) => {
    setBusy(true);
    const result = await run(artifactsEnvironment.share, {
      environmentId,
      input: { number: artifact.number, until: day.toISOString() },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: "The link was not made",
        description: reasonOf(squashAtomCommandFailure(result)),
      });
      return null;
    }
    const address = linkOf(environmentId, result.value.token);
    if (address === null) {
      toastManager.add({ type: "error", title: "Reconnect to the server and try again" });
      return null;
    }
    setMade({ number: artifact.number, link: address });
    return address;
  };

  const stop = async () => {
    setBusy(true);
    const result = await run(artifactsEnvironment.stopSharing, {
      environmentId,
      input: { number: artifact.number },
    });
    setBusy(false);
    if (result._tag === "Failure")
      toastManager.add({
        type: "error",
        title: "The link was not switched off",
        description: reasonOf(squashAtomCommandFailure(result)),
      });
    else setMade(null);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="sm" variant="outline" />}>
        <Link2Icon />
        {until === null ? "Share by a link" : `Shared until ${dayLabel(until)}`}
      </PopoverTrigger>
      <PopoverPopup align="end" aria-label="Share by a link" className="w-80">
        <div className="flex flex-col gap-3">
          <PopoverTitle>Share by a link</PopoverTitle>
          {onlyHere ? (
            <p className="text-sm text-muted-foreground">
              This app reaches the server at an address of this computer, so the link opens only on
              this computer. Open Moorage Next at an address others can reach to share it with them.
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">
              Anyone with the link sees this version, without signing in, until the end of the day
              you choose.
            </p>
          )}
          {link !== null ? (
            <div className="flex gap-2">
              <Input
                aria-label="Link"
                readOnly
                value={link}
                onFocus={(event) => event.target.select()}
              />
              <Button
                size="icon-sm"
                variant="outline"
                aria-label="Copy link"
                onClick={() => void copy(link)}
              >
                <CopyIcon />
              </Button>
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="text-muted-foreground">Ends</span>
            <Popover open={calendar} onOpenChange={setCalendar}>
              <PopoverTrigger render={<Button size="sm" variant="outline" disabled={busy} />}>
                {dayLabel(end)}
                <CalendarIcon className="text-muted-foreground" />
              </PopoverTrigger>
              <PopoverPopup align="end" aria-label="Choose the day the link ends">
                <Calendar
                  mode="single"
                  required
                  selected={end}
                  defaultMonth={end}
                  {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
                  disabled={{ before: today }}
                  onSelect={(day) => {
                    setCalendar(false);
                    const last = endOfDay(day);
                    if (share === null) setChosen(last);
                    else void ask(last);
                  }}
                />
              </PopoverPopup>
            </Popover>
          </div>
          <div className="flex justify-end gap-2">
            {share === null ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void ask(end)}>
                <Link2Icon />
                Make the link
              </Button>
            ) : (
              <>
                <Button size="sm" variant="ghost-muted" disabled={busy} onClick={() => void stop()}>
                  <Link2OffIcon />
                  Switch off
                </Button>
                {link === null ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void ask(end).then((address) => {
                        if (address !== null) void copy(address);
                      })
                    }
                  >
                    <CopyIcon />
                    Copy link
                  </Button>
                ) : null}
              </>
            )}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
