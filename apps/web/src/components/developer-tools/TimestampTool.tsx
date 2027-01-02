import { msg, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useToolResult } from "./ToolFields";
import { initTimestampDraft, useToolbox, useToolInput } from "./toolboxStore";
import { localTimestamp, timestampDate, type TimestampUnit } from "./tools.logic";

const partLabels = {
  year: msg("Year"),
  month: msg("Month"),
  day: msg("Day"),
  hour: msg("Hour"),
  minute: msg("Minute"),
  second: msg("Second"),
};
type DatePart = keyof typeof partLabels;
type Conversion = "timestamp" | "localDate" | "parts";
const unitKeys = { timestamp: "unit", localDate: "dateUnit", parts: "partsUnit" } as const;

function currentSeconds() {
  return Math.floor(Date.now() / 1000);
}

function TimestampClock({ visible }: { visible: boolean }) {
  const gt = useGT();
  const [value, setValue] = useState(currentSeconds);
  const [running, setRunning] = useState(true);
  const [wasVisible, setWasVisible] = useState(visible);
  if (wasVisible !== visible) {
    setWasVisible(visible);
    if (visible && running) setValue(currentSeconds());
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sample the system clock only while the visible clock is running.
  useEffect(() => {
    if (!running || !visible) return;
    const timer = window.setInterval(() => setValue(currentSeconds()), 1000);
    return () => window.clearInterval(timer);
  }, [running, visible]);
  const refresh = () => setValue(currentSeconds());
  return (
    <section className="grid gap-2 border-b pb-3">
      <h3 className="text-sm font-medium">{gt("Current Unix timestamp")}</h3>
      <div className="flex flex-wrap items-center gap-2">
        <span className="me-auto select-text font-mono text-lg tabular-nums">{value}</span>
        <Button
          size="sm"
          variant="outline"
          disabled={running}
          onClick={() => {
            refresh();
            setRunning(true);
          }}
        >
          {gt("Start")}
        </Button>
        <Button size="sm" variant="outline" disabled={!running} onClick={() => setRunning(false)}>
          {gt("Stop")}
        </Button>
        <Button size="sm" variant="outline" onClick={refresh}>
          {gt("Refresh")}
        </Button>
      </div>
    </section>
  );
}

function PartField({ part }: { part: DatePart }) {
  const m = useMessages();
  const [value, setValue] = useToolInput(part);
  return (
    <label className="grid min-w-0 gap-1 text-xs">
      {m(partLabels[part])}
      <Input
        font="mono"
        inputMode="numeric"
        maxLength={part === "year" ? 4 : 2}
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
    </label>
  );
}

function convertDraft(mode: Conversion, unit: TimestampUnit) {
  const drafts = useToolbox.getState().drafts;
  if (mode === "timestamp") {
    const date = timestampDate(drafts.timestamp ?? "", unit);
    return date.toLocaleString(undefined, { timeZoneName: "short" }) + "\n" + date.toISOString();
  }
  const { year, month, day, hour, minute, second } = drafts;
  const input =
    mode === "parts"
      ? `${year}/${month}/${day} ${hour}:${minute}:${second}`
      : (drafts.localDate ?? "");
  return String(localTimestamp(input, unit));
}

function UnitPicker({
  unit,
  onChange,
}: {
  unit: TimestampUnit;
  onChange: (unit: TimestampUnit) => void;
}) {
  const gt = useGT();
  const items = [
    { value: "seconds", label: gt("Seconds") },
    { value: "milliseconds", label: gt("Milliseconds") },
  ] as const;
  return (
    <Select
      items={items}
      value={unit}
      onValueChange={(value) => {
        if (value) onChange(value);
      }}
    >
      <SelectTrigger size="sm" aria-label={gt("Timestamp unit")}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function PartsInput() {
  return (
    <div className="grid grid-cols-3 gap-2">
      {(Object.keys(partLabels) as DatePart[]).map((part) => (
        <PartField key={part} part={part} />
      ))}
    </div>
  );
}

function ConversionInput({ mode, label }: { mode: "timestamp" | "localDate"; label: string }) {
  const [value, setValue] = useToolInput(mode);
  return (
    <Input
      font="mono"
      aria-label={label}
      placeholder={mode === "timestamp" ? undefined : "2026/12/02 09:30:00"}
      value={value}
      onChange={(event) => setValue(event.target.value)}
    />
  );
}

function TimestampConversion({ mode }: { mode: Conversion }) {
  const gt = useGT();
  const [draftUnit, setUnit] = useToolInput(unitKeys[mode]);
  const unit = draftUnit === "milliseconds" ? "milliseconds" : "seconds";
  const result = useToolResult();
  const title =
    mode === "timestamp"
      ? gt("Unix timestamp")
      : mode === "localDate"
        ? gt("Local date and time")
        : gt("Date and time fields");
  return (
    <form
      aria-label={title}
      className="grid min-w-0 gap-2 border-b pb-3 last:border-0"
      onChange={result.clear}
      onSubmit={(event) => {
        event.preventDefault();
        result.run(
          () => convertDraft(mode, unit),
          () =>
            mode === "timestamp"
              ? gt("Enter a valid integer timestamp in the selected unit.")
              : gt("Enter a valid local date and time (YYYY/MM/DD HH:mm:ss)."),
        );
      }}
    >
      <h3 className="text-sm font-medium">{title}</h3>
      {mode === "parts" ? <PartsInput /> : <ConversionInput mode={mode} label={title} />}
      <div className="flex flex-wrap items-center gap-2">
        <div>
          <UnitPicker
            unit={unit}
            onChange={(value) => {
              setUnit(value);
              result.clear();
            }}
          />
        </div>
        <Button type="submit" size="sm">
          {mode === "timestamp" ? gt("Convert") : gt("Convert to Unix timestamp")}
        </Button>
      </div>
      {result.output}
    </form>
  );
}

export function TimestampTool({ visible = true }: { visible?: boolean }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Seed default timestamp and year drafts in the window store when first opened.
  useEffect(() => {
    initTimestampDraft();
  }, []);
  return (
    <>
      <TimestampClock visible={visible} />
      <TimestampConversion mode="timestamp" />
      <TimestampConversion mode="localDate" />
      <TimestampConversion mode="parts" />
    </>
  );
}
