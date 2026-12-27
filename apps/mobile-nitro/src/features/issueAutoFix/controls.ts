import type { ServerConfig } from "@t3tools/contracts/server";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueAutoFixRule } from "@t3tools/contracts/issueAutoFix";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { M } from "gt-i18n";
import type { ComponentType, ReactNode } from "react";
import type { AutoFixCommands } from "./selection.ts";

export type EditorParams = { environmentId: EnvironmentId; rule: IssueAutoFixRule | null };
export type TestParams = { environmentId: EnvironmentId; ruleId: string };
type Container = { children: ReactNode };
export type Controls = {
  Page: ComponentType<Container>;
  Config: ComponentType<{
    environmentId: EnvironmentId;
    children: (config: ServerConfig | null) => ReactNode;
  }>;
  Confirmation: ComponentType<Container & { title: string; close: () => void }>;
  Section: ComponentType<
    Container & { title?: string; footer?: string; problem?: string; separated?: boolean }
  >;
  Card: ComponentType<Container>;
  Actions: ComponentType<Container>;
  Badge: ComponentType<{ children: string }>;
  Note: ComponentType<{ children: string; tone?: "danger" }>;
  Title: ComponentType<{ children: string; onPress?: () => void }>;
  Button: ComponentType<{
    label: string;
    disabled?: boolean;
    onPress: () => void;
    tone?: "danger" | "primary" | "text";
    fullWidth?: boolean;
  }>;
  Toggle: ComponentType<{
    title: string;
    value: boolean;
    onChange: (next: boolean) => void;
    disabled?: boolean;
  }>;
  Field: ComponentType<{
    label: string;
    value: string;
    onChange: (value: string) => void;
    kind?: "integer" | "decimal" | "multiline";
  }>;
  Picker: ComponentType<{
    label: string;
    value: string;
    options: readonly { id: string; title: string; selected: boolean }[];
    onSelect: (id: string) => void;
  }>;
};
export type ScreenProps = {
  ui: Controls;
  m: M;
  registry: AtomRegistry.AtomRegistry;
  commands: AutoFixCommands;
  targets: readonly {
    environmentId: EnvironmentId;
    label: string;
    serverConfig: EnvironmentServerConfig;
  }[];
  projects: readonly EnvironmentProject[];
};
