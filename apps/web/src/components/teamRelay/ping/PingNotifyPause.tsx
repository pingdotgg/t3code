import {
  pingPausePresets,
  pingQuiet,
  type PingNotificationPrefs,
  type PingPausePreset,
} from "@t3tools/client-runtime/state/ping-notify";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { BellIcon, BellOffIcon, CalendarClockIcon, ClockIcon, Settings2Icon } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../../ui/menu";
import { useClientSettings } from "~/hooks/useSettings";
import { formatUpcomingTimestamp } from "~/timestampFormat";
import type { PingNotifications } from "./usePingNotifications";

const PRESET_LABELS: Record<PingPausePreset, string | Msg> = {
  "30m": msg("For 30 minutes"),
  "1h": msg("For 1 hour"),
  "2h": msg("For 2 hours"),
  "4h": msg("For 4 hours"),
  tomorrow: msg("Until tomorrow morning"),
  monday: msg("Until Monday morning"),
};

/** A time as the `datetime-local` input writes it, on this device's clock. */
const localInput = (time: number) => {
  const date = new Date(time);
  return new Date(time - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

/** "Paused until 5:00 PM", "Quiet until your schedule starts", or null while Ping notifies. */
export function usePingQuietLabel(prefs: PingNotificationPrefs, now: number): string | null {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const quiet = pingQuiet(prefs, now);
  if (quiet === null) return null;
  if (quiet._tag === "schedule") return gt`Outside your notification schedule`;
  const time = formatUpcomingTimestamp(
    new Date(quiet.until).toISOString(),
    timestampFormat,
    now,
    undefined,
    m,
  );
  return gt`Paused until ${{ time }}`;
}

/** The bell that pauses every Ping notification, and says until when while they are paused. */
export function PingPauseMenu({
  notifications,
  now,
  variant,
}: {
  readonly notifications: PingNotifications;
  readonly now: number;
  /** An icon until something is paused, or in Settings always a labelled button. */
  readonly variant: "sidebar" | "settings";
}) {
  const gt = useGT();
  const m = useMessages();
  const [choosing, setChoosing] = useState(false);
  const { prefs, update } = notifications;
  const quiet = pingQuiet(prefs, now);
  const paused = quiet?._tag === "paused";
  const label = usePingQuietLabel(prefs, now);
  const pause = (pausedUntil: number | undefined) => update({ pausedUntil });
  // The list is made when the menu opens, so "1 hour" counts from then.
  const [presets, setPresets] = useState<ReturnType<typeof pingPausePresets>>([]);
  const trigger =
    variant === "settings" ? (
      <Button size="sm" variant="outline" />
    ) : paused ? (
      <Button size="micro" variant="secondary" />
    ) : (
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={label ? gt`Pause notifications. ${{ label }}` : gt`Pause notifications`}
      />
    );
  return (
    <>
      <Menu
        onOpenChange={(open) => {
          if (open)
            setPresets(
              pingPausePresets(Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone),
            );
        }}
      >
        <MenuTrigger render={trigger}>
          {quiet ? <BellOffIcon /> : <BellIcon />}
          {paused ? label : variant === "settings" ? gt`Pause` : null}
        </MenuTrigger>
        <MenuPopup align="start" className="w-60">
          {paused ? (
            <>
              <MenuItem onClick={() => pause(undefined)}>
                <BellIcon />
                {gt`Resume notifications`}
              </MenuItem>
              <MenuSeparator />
            </>
          ) : null}
          <MenuGroup>
            <MenuGroupLabel>
              {paused ? gt`Change to` : (label ?? gt`Pause notifications`)}
            </MenuGroupLabel>
            {presets.map(({ id, until }) => (
              <MenuItem key={id} onClick={() => pause(until)}>
                <ClockIcon />
                {m(PRESET_LABELS[id])}
              </MenuItem>
            ))}
            <MenuItem onClick={() => setChoosing(true)}>
              <CalendarClockIcon />
              {gt`Custom time…`}
            </MenuItem>
          </MenuGroup>
          {variant === "sidebar" ? (
            <>
              <MenuSeparator />
              <MenuItem render={<Link to="/settings/general" hash="ping-notification-schedule" />}>
                <Settings2Icon />
                {gt`Schedule and keywords`}
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
      {choosing ? (
        <PauseUntilDialog
          onClose={() => setChoosing(false)}
          onPause={(until) => {
            setChoosing(false);
            pause(until);
          }}
        />
      ) : null}
    </>
  );
}

function PauseUntilDialog({
  onClose,
  onPause,
}: {
  readonly onClose: () => void;
  readonly onPause: (until: number) => void;
}) {
  const gt = useGT();
  const id = useId();
  const [value, setValue] = useState(() => localInput(Date.now() + 3_600_000));
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="sm:max-w-sm">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            const until = new Date(value).getTime();
            if (until > Date.now()) onPause(until);
            else setError(gt`Choose a valid date and time in the future.`);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Pause notifications</T>
            </DialogTitle>
            <DialogDescription>
              <T>New messages still count as unread. Nothing pops up until this time.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Label className="flex flex-col items-stretch" htmlFor={id}>
              <T>Pause until</T>
              <Input
                nativeInput
                id={id}
                type="datetime-local"
                required
                aria-invalid={error !== null}
                aria-describedby={error ? `${id}-error` : undefined}
                value={value}
                onChange={(event) => {
                  setValue(event.target.value);
                  setError(null);
                }}
              />
            </Label>
            {error ? (
              <p id={`${id}-error`} role="alert" className="mt-2 text-destructive text-sm">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit">
              <T context="verb, stop notifications for a while">Pause</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
