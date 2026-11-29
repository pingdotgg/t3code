import type {
  BotId,
  BotMcpConnection,
  BotSignInCard as BotSignInCardValue,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown]>,
  openedUrls: [] as string[],
  results: {} as Record<string, unknown>,
}));

type Children = { readonly children?: ReactNode };

vi.mock("react-native", () => ({
  View: ({ children }: Children) => <div>{children}</div>,
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: async () => {},
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: Children) => <span>{children}</span>,
  AppTextInput: (props: {
    readonly accessibilityLabel: string;
    readonly value: string;
    readonly onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      onChange={(event) => props.onChangeText(event.target.value)}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: {
    readonly label: string;
    readonly disabled?: boolean;
    readonly onPress: () => void;
  }) => (
    <button type="button" disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: async (url: string) => {
    harness.openedUrls.push(url);
    return true;
  },
}));
vi.mock("../../state/botPlatform", () => ({
  botPlatformEnvironment: Object.fromEntries(
    ["signInStart", "signInOpen", "signInFinish", "signInCancel", "signInRestart"].map((name) => [
      name,
      { label: name },
    ]),
  ),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: { readonly label: string }) => async (target: { readonly input: unknown }) => {
      harness.calls.push([command.label, target.input]);
      return { _tag: "Success", value: harness.results[command.label] };
    },
}));
vi.mock("./use-bot-platform", () => ({
  botCommandError: (result: { readonly _tag: string }) =>
    result._tag === "Success" ? null : "failed",
}));

import { BotSignInCard } from "./BotSignInCard";

const connection = {
  id: "connection-1",
  serviceKey: "notes",
  name: "Notes",
  serverUrl: "https://notes.example.com/mcp",
  state: "needs_sign_in",
  tools: [],
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  lastConnectedAt: null,
  lastError: null,
} as unknown as BotMcpConnection;

function card(state: BotSignInCardValue["state"]): BotSignInCardValue {
  return {
    id: "card-1",
    connectionId: connection.id,
    botId: "bot-1",
    threadId: "thread-1",
    serviceName: "Notes",
    providerDomain: null,
    state,
    createdAt: "2026-11-01T00:00:00.000Z",
    // Far enough ahead that the card stays actionable whenever the test runs.
    expiresAt: "2999-01-01T00:00:00.000Z",
    completedAt: null,
    error: null,
  } as unknown as BotSignInCardValue;
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("signs in from a phone by pasting the callback address the browser landed on", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.calls = [];
  harness.openedUrls = [];
  harness.results = {
    signInStart: { card: card("waiting") },
    signInOpen: { url: "https://auth.example.com/authorize?state=s" },
    signInFinish: { card: card("connected") },
  };
  const onConnected = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
  try {
    act(() =>
      root.render(
        <BotSignInCard
          environmentId={"environment-1" as EnvironmentId}
          connection={connection}
          botId={"bot-1" as BotId}
          threadId={"thread-1" as ThreadId}
          onConnected={onConnected}
        />,
      ),
    );
    await act(async () => button("Sign in")!.click());
    expect(harness.openedUrls).toEqual(["https://auth.example.com/authorize?state=s"]);

    // Nothing to finish until an address is pasted.
    expect(button("Complete sign-in")!.disabled).toBe(true);
    const field = container.querySelector("input")!;
    act(() => typeInto(field, "  http://127.0.0.1:43123/callback?code=abc&state=s\n"));
    await act(async () => button("Complete sign-in")!.click());

    expect(harness.calls).toEqual([
      ["signInStart", { connectionId: "connection-1", botId: "bot-1", threadId: "thread-1" }],
      ["signInOpen", { cardId: "card-1" }],
      [
        "signInFinish",
        { cardId: "card-1", callbackUrl: "http://127.0.0.1:43123/callback?code=abc&state=s" },
      ],
    ]);
    expect(container.textContent).toContain("Signed in to Notes");
    expect(onConnected).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
  }
});

it("offers only Try again once a sign-in expired, and restarts that card", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.calls = [];
  harness.openedUrls = [];
  harness.results = {
    signInStart: { card: card("expired") },
    signInRestart: { card: card("waiting") },
    signInOpen: { url: "https://auth.example.com/authorize?state=t" },
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  const labels = () => [...container.querySelectorAll("button")].map((node) => node.textContent);
  try {
    act(() =>
      root.render(
        <BotSignInCard environmentId={"environment-1" as EnvironmentId} connection={connection} />,
      ),
    );
    await act(async () => container.querySelector("button")!.click());
    expect(labels()).toEqual(["Try again"]);
    expect(harness.openedUrls).toEqual([]);

    await act(async () => container.querySelector("button")!.click());
    expect(harness.calls.map(([name]) => name)).toEqual([
      "signInStart",
      "signInRestart",
      "signInOpen",
    ]);
    expect(harness.openedUrls).toEqual(["https://auth.example.com/authorize?state=t"]);
    expect(labels()).toContain("Complete sign-in");
  } finally {
    act(() => root.unmount());
  }
});
