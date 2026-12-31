import { pingQuiet } from "@t3tools/client-runtime/state/ping-notify";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PingNotificationSchedule } from "@t3tools/contracts/pingState";
import { cleanPingKeywords } from "@t3tools/shared/pingKeywords";
import { useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { SettingsRow } from "../../settings/settingsLayout";
import { useSearchableSetting } from "../../settings/settingsSearch";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { weekStartsOn } from "~/timestampFormat";
import { useTeamRelayChatEnvironmentId } from "../teamRelayAvailability";
import { usePresenceClock } from "../TeamRelayPresence";
import { PingPauseMenu, usePingQuietLabel } from "./PingNotifyPause";
import { usePingNotifications, type PingNotifications } from "./usePingNotifications";

const here = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const workHours = (): PingNotificationSchedule => ({
  days: [1, 2, 3, 4, 5],
  from: "09:00",
  to: "17:00",
  timeZone: here(),
});

/** The Ping rows that follow the person between their computers; none while the flag is off. */
export function PingNotifySettings() {
  const environmentId = useTeamRelayChatEnvironmentId();
  return environmentId ? <Rows environmentId={environmentId} /> : null;
}

function Rows({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const notifications = usePingNotifications(environmentId);
  if (!notifications) return null;
  return (
    <>
      <PauseRow notifications={notifications} />
      <ScheduleRow notifications={notifications} />
      <KeywordsRow notifications={notifications} />
    </>
  );
}

function PauseRow({ notifications }: { readonly notifications: PingNotifications }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const now = usePresenceClock();
  const label = usePingQuietLabel(notifications.prefs, now);
  // While paused the button itself says until when.
  const scheduled = pingQuiet(notifications.prefs, now)?._tag === "schedule";
  return (
    <SettingsRow
      {...searchableSetting("ping-notification-pause")}
      description={gt`Stop Ping's notifications for a while, on all your computers. New messages still count as unread.`}
      status={scheduled ? label : null}
      control={<PingPauseMenu notifications={notifications} now={now} variant="settings" />}
    />
  );
}

/** The week's days in this place's order, as 0 (Sunday) to 6. */
const WEEK = Array.from({ length: 7 }, (_, index) => ((weekStartsOn ?? 0) + index) % 7);
// 2024-01-07 was a Sunday.
const dayName = (locale: string | undefined, day: number, weekday: "short" | "long") =>
  new Intl.DateTimeFormat(locale, { weekday, timeZone: "UTC" }).format(Date.UTC(2024, 0, 7 + day));

function ScheduleRow({ notifications }: { readonly notifications: PingNotifications }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const searchableSetting = useSearchableSetting();
  const {
    prefs: { schedule },
    update,
  } = notifications;
  const change = (patch: Partial<PingNotificationSchedule>) =>
    update({ schedule: { ...(schedule ?? workHours()), ...patch } });
  const zones = [...new Set([here(), ...(schedule ? [schedule.timeZone] : [])])];
  const everyZone = Intl.supportedValuesOf("timeZone").filter((zone) => !zones.includes(zone));
  return (
    <SettingsRow
      {...searchableSetting("ping-notification-schedule")}
      description={gt`Only notify me on these days and hours, on all your computers. Outside them, messages wait as unread.`}
      control={
        <Switch
          aria-label={gt`Ping notification schedule`}
          checked={schedule !== undefined}
          onCheckedChange={(on) => update({ schedule: on ? workHours() : undefined })}
        />
      }
    >
      {schedule ? (
        <div className="flex flex-wrap items-center gap-2 pt-3 pb-2">
          <ToggleGroup
            multiple
            aria-label={gt`Days`}
            value={schedule.days.map(String)}
            onValueChange={(days) => change({ days: days.map(Number).toSorted((a, b) => a - b) })}
          >
            {WEEK.map((day) => (
              <Toggle key={day} value={String(day)} aria-label={dayName(locale, day, "long")}>
                {dayName(locale, day, "short")}
              </Toggle>
            ))}
          </ToggleGroup>
          <TimeInput
            label={gt`Notify from`}
            value={schedule.from}
            onChange={(from) => change({ from })}
          />
          <span className="text-muted-foreground text-xs">
            {gt({ context: "between two times, as in: 09:00 to 17:00" })`to`}
          </span>
          <TimeInput
            label={gt`Notify until`}
            value={schedule.to}
            onChange={(to) => change({ to })}
          />
          <Select
            value={schedule.timeZone}
            onValueChange={(timeZone) => {
              if (timeZone !== null) change({ timeZone });
            }}
          >
            <SelectTrigger size="sm" className="w-52" aria-label={gt`Time zone`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {[...zones, ...everyZone].map((zone) => (
                <SelectItem hideIndicator key={zone} value={zone}>
                  {zone}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
    </SettingsRow>
  );
}

function TimeInput({
  label,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Input
      nativeInput
      size="sm"
      type="time"
      className="w-32"
      aria-label={label}
      value={value}
      onChange={(event) => {
        // Empty while someone types it.
        if (/^\d{2}:\d{2}$/.test(event.target.value)) onChange(event.target.value);
      }}
    />
  );
}

function KeywordsRow({ notifications }: { readonly notifications: PingNotifications }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [draft, setDraft] = useState("");
  const {
    prefs: { keywords },
    update,
  } = notifications;
  return (
    <SettingsRow
      {...searchableSetting("ping-notification-keywords")}
      description={gt`A message with one of these words notifies you like a mention, in any channel you're in. Whole words, upper or lower case.`}
    >
      <div className="flex flex-col gap-2 pt-3 pb-2">
        {keywords.length > 0 ? (
          <ul aria-label={gt`Keywords`} className="flex flex-wrap gap-1.5">
            {keywords.map((keyword) => (
              <li key={keyword}>
                <Badge variant="outline">
                  {keyword}
                  <button
                    type="button"
                    className="-me-0.5 cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    aria-label={gt`Remove ${{ keyword }}`}
                    onClick={() =>
                      update({ keywords: keywords.filter((word) => word !== keyword) })
                    }
                  >
                    <XIcon aria-hidden className="size-3" />
                  </button>
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
        <form
          className="flex max-w-sm gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const next = cleanPingKeywords([...keywords, ...draft.split(",")]);
            setDraft("");
            if (next.length > keywords.length) update({ keywords: next });
          }}
        >
          <Input
            size="sm"
            aria-label={gt`Add a keyword`}
            placeholder={gt`Add a keyword`}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" disabled={!draft.trim()}>
            <PlusIcon />
            {gt({ context: "add a keyword to a list" })`Add`}
          </Button>
        </form>
      </div>
    </SettingsRow>
  );
}
