import {
  EnvironmentId,
  type HttpQuotaAccount,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { ui } = vi.hoisted(() => ({ ui: { language: "en" } }));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode;
    className?: string;
    style?: object;
  }) => (
    <div className={className} style={style}>
      {children}
    </div>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../lib/useUiTranslation", () => ({
  useUiLanguage: () => ui.language,
  useUiTranslation: () => (message: string, values?: Record<string, unknown>) =>
    message.replace(/\{(\w+)\}/g, (_, key: string) => String(values?.[key] ?? "")),
}));
vi.mock("./UsageQuotaLogin", () => ({
  UsageQuotaLogin: ({ account, notice }: { account: { label: string }; notice: string | null }) => (
    <span data-testid="quota-login">
      {account.label}
      {notice}
    </span>
  ),
}));
vi.mock("./UsageLimitsSection", () => ({
  resetLabels: (window: { resetsAt?: string }) =>
    window.resetsAt ? { full: "resets in 2d 3h", compact: "2d 3h" } : null,
}));

import { UsageHttpQuotaSource } from "./UsageHttpQuotaSource";

const environmentId = EnvironmentId.make("environment");
const now = Date.parse("2026-12-03T00:00:00.000Z");

function source(account: HttpQuotaAccount) {
  return {
    id: "source",
    kind: "http",
    label: "Acme · Quota",
    checkedAt: "2026-12-03T00:00:00.000Z",
    accounts: [],
    quotaAccounts: [account],
    environmentId,
  } as unknown as UsageLimitSourceSnapshot & { readonly environmentId: EnvironmentId };
}

function account(overrides: Partial<HttpQuotaAccount> = {}): HttpQuotaAccount {
  return {
    id: "account",
    label: "Plan",
    status: "ok",
    windows: [
      {
        id: "session",
        kind: "session",
        label: "Session",
        usedPercent: 40,
        resetsAt: "2026-12-05T00:00:00.000Z",
      },
    ],
    ...overrides,
  } as HttpQuotaAccount;
}

async function render(element: ReactNode) {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(element));
  return {
    container,
    unmount: () => act(async () => root.unmount()),
  };
}

function view(accountValue: HttpQuotaAccount) {
  return <UsageHttpQuotaSource source={source(accountValue)} now={now} />;
}

it("shows 0% left with an empty but visible track", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const rendered = await render(
    view(
      account({
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
      }),
    ),
  );

  expect(rendered.container.textContent).toContain("0% left");
  const track = rendered.container.querySelector(".overflow-hidden");
  expect(track).not.toBeNull();
  expect(track?.querySelector("[style]")).toBeNull();
  await rendered.unmount();
});

it("fills the whole track when 100% remains", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const rendered = await render(
    view(
      account({
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 0 }],
      }),
    ),
  );

  expect(rendered.container.textContent).toContain("100% left");
  const fill = rendered.container.querySelector(".overflow-hidden [style]");
  expect(fill?.getAttribute("style")).toContain("width: 100%");
  await rendered.unmount();
});

it("omits the reset line when a window has no reset time", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const rendered = await render(
    view(
      account({
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
      }),
    ),
  );

  expect(rendered.container.textContent).toContain("75% left");
  expect(rendered.container.textContent).not.toContain("resets");
  await rendered.unmount();
});

it("uses the current language for a long window label", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ui.language = "zh-CN";
  const rendered = await render(
    view(
      account({
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            labels: { "zh-CN": "每周可用的高级推理模型额度窗口" },
            usedPercent: 12,
          },
        ],
      }),
    ),
  );

  expect(rendered.container.textContent).toContain("每周可用的高级推理模型额度窗口");
  expect(rendered.container.textContent).not.toContain("Session");
  ui.language = "en";
  await rendered.unmount();
});

it("keeps last known windows and the sign-in notice when the account needs auth", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const rendered = await render(view(account({ status: "needs_auth" })));

  const text = rendered.container.textContent ?? "";
  expect(text).toContain("Sign in again to the quota provider, then refresh limits.");
  expect(text).toContain("60% left");
  await rendered.unmount();
});

it("shows used percent and fills the bar by used amount when showUsed is enabled", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const rendered = await render(
    <UsageHttpQuotaSource
      source={source(
        account({
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 40 }],
        }),
      )}
      now={now}
      showUsed
    />,
  );

  expect(rendered.container.textContent).toContain("40% used");
  const fill = rendered.container.querySelector(".overflow-hidden [style]");
  expect(fill?.getAttribute("style")).toContain("width: 40%");
  await rendered.unmount();
});
