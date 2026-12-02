import { recordServerClock } from "@t3tools/client-runtime/clock";
import type { KinWorkingItem } from "@t3tools/client-runtime/kin/kinChatWorking";
import type { EnvironmentId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { KinWorkingSheet } from "./KinWorkingSheet";

type Props = { readonly children?: ReactNode } & Record<string, unknown>;

const STARTED_AT = "2026-12-02T10:00:00.000Z";
const STARTED_AT_MS = Date.parse(STARTED_AT);

vi.mock("react-native", () => {
  const box = ({ children }: Props) => <div>{children}</div>;
  return { View: box, Pressable: box, ScrollView: box };
});
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: Props) => <span>{children}</span>,
}));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/IconButton", () => ({ IconButton: () => null }));
vi.mock("../../../components/ui/Dialog", () => ({ alert: () => {}, confirm: () => {} }));
vi.mock("../../../components/ui/Sheet", () => ({
  Sheet: ({ children }: Props) => <section>{children}</section>,
}));
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => async () => null }));
vi.mock("../state/kinClient", () => ({ kinClient: { leadInterrupt: {} } }));
vi.mock("./KinAvatar", () => ({ KinAvatar: () => null }));
// This phone reads three minutes and five seconds after the run started.
vi.mock("../../threads/use-visible-second-clock", () => ({
  useVisibleSecondClock: () => STARTED_AT_MS + 185_000,
}));

const item: KinWorkingItem = {
  key: "agent:asha",
  kind: "agent",
  agentId: null,
  name: "Asha",
  doing: null,
  state: "Working",
  held: false,
  since: STARTED_AT,
  wakeupId: null,
  open: null,
};

it("counts a row's time by the host's clock when this phone's is two minutes fast", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const environmentId = "env-fast" as EnvironmentId;
  recordServerClock(environmentId, {
    serverTimeMs: STARTED_AT_MS + 60_000,
    requestedAtMs: STARTED_AT_MS + 180_000,
    receivedAtMs: STARTED_AT_MS + 180_000,
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <KinWorkingSheet
        environmentId={environmentId}
        items={[item]}
        canInterrupt={false}
        stop={{ stopping: null, failed: null, confirmStop: () => {} }}
        onOpen={() => {}}
        onClose={() => {}}
      />,
    ),
  );
  const texts = [...container.querySelectorAll("span")].map((span) => span.textContent);
  act(() => root.unmount());
  expect(texts).toContain("1m 5s");
});
