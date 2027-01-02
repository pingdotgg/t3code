import { msg } from "gt-react";
import { create } from "zustand";

export const defaultCron = "* * * * * ?";

export const DEVELOPER_TOOLS = [
  "base64",
  "json",
  "url",
  "timestamp",
  "uuid",
  "cron",
  "diff",
  "password",
  "datastore",
  "subnet",
] as const;

export type DeveloperTool = (typeof DEVELOPER_TOOLS)[number];

export function isDeveloperTool(value: unknown): value is DeveloperTool {
  return (DEVELOPER_TOOLS as readonly unknown[]).includes(value);
}

export const toolLabels: Record<DeveloperTool, string> = {
  base64: msg("Base64"),
  json: msg("JSON"),
  url: msg("URL parameters"),
  timestamp: msg("Unix timestamp"),
  uuid: msg("UUID v7"),
  cron: msg("Cron expression"),
  diff: msg("Text diff"),
  password: msg("Password generator"),
  datastore: msg("Data storage"),
  subnet: msg("Subnet calculator"),
};

type InputKey =
  | Exclude<DeveloperTool, "password" | "datastore" | "subnet">
  | "revised"
  | "cronApplied"
  | "zone"
  | "unit"
  | "localDate"
  | "dateUnit"
  | "partsUnit"
  | "year"
  | "month"
  | "day"
  | "hour"
  | "minute"
  | "second"
  | "datastoreBase"
  | "datastoreUnit"
  | "datastoreValue"
  | "subnetIp"
  | "subnetPrefix"
  | "subnetMask"
  | "subnetSizingPrefix"
  | "subnetSplitMode"
  | "subnetSplitValue"
  | "subnetConvertDotted";

export const useToolbox = create<{
  drafts: Partial<Record<InputKey, string>>;
}>(() => ({
  drafts: { uuid: "1", cron: defaultCron, cronApplied: defaultCron },
}));

export function initTimestampDraft() {
  useToolbox.setState((state) => {
    if (state.drafts.timestamp !== undefined) return state;
    const now = new Date();
    return {
      drafts: {
        ...state.drafts,
        timestamp: String(Math.floor(now.getTime() / 1000)),
        year: String(now.getFullYear()),
      },
    };
  });
}

export function useToolInput(key: InputKey, initial = "") {
  const value = useToolbox((state) => state.drafts[key] ?? initial);
  const setValue = (text: string) =>
    useToolbox.setState((state) => ({
      drafts: { ...state.drafts, [key]: text },
    }));
  return [value, setValue] as const;
}
