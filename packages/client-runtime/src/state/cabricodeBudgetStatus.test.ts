import { describe, expect, it } from "@effect/vitest";
import { type CabriCodeBudgetNotice, CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { m } from "gt-i18n";
import { vi } from "vite-plus/test";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { createAccountAtoms } from "./cabricodeAccount.ts";
import {
  budgetNoticeText,
  createBudgetStatusAtoms,
  dismissBudgetNotice,
  shownBudgetNotice,
} from "./cabricodeBudgetStatus.ts";
import { runAtomCommand } from "./runtime.ts";

const notice = (changes: Partial<CabriCodeBudgetNotice> = {}): CabriCodeBudgetNotice => ({
  budgetId: "b-org",
  scopeType: "org",
  scopeLabel: "Acme",
  status: "warning",
  month: "2026-12",
  monthlyUsdLimitMicros: 100_000_000,
  monthlyTokenLimit: null,
  currentUsdMicros: 85_500_000,
  currentTokens: 1_000,
  percentUsed: 85,
  ...changes,
});
const relayUrl = "https://cloud.example.com";
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("createBudgetStatusAtoms", () => {
  it("asks for the active org every ten minutes, and forgets the org it left", async () => {
    vi.useFakeTimers();
    let active = "org-1";
    let online = false;
    const asked: Array<string> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const { pathname } = new URL(request.url);
        if (pathname === "/v1/account/active-org") {
          if (request.method === "PUT") active = "org-2";
          return HttpClientResponse.fromWeb(
            request,
            online
              ? Response.json({ activeOrganizationId: active, organizations: [] })
              : new Response(null, { status: 503 }),
          );
        }
        asked.push(pathname);
        return HttpClientResponse.fromWeb(
          request,
          pathname === "/v1/orgs/org-1/budget-status"
            ? Response.json({ budgets: [notice()] })
            : new Response(null, { status: 503 }),
        );
      }),
    );
    const runtime = Atom.runtime(Layer.succeed(HttpClient.HttpClient, client));
    const options = { label: "test", relayUrl: () => relayUrl };
    const { activeOrgAtom, setActiveOrg } = createAccountAtoms(runtime, options);
    const { noticesAtom } = createBudgetStatusAtoms(runtime, { ...options, activeOrgAtom });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(noticesAtom);
    try {
      await flush();
      expect(registry.get(noticesAtom)).toEqual([]);
      registry.set(managedRelaySessionAtom, {
        accountId: "user-1",
        readClerkToken: () => Effect.succeed("jwt-1"),
        signIn: Effect.succeedNone,
      });
      await flush();
      expect(asked).toEqual([]);

      online = true;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(registry.get(noticesAtom)).toEqual([notice()]);
      expect(asked).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(599_000);
      expect(asked).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asked).toHaveLength(2);

      await runAtomCommand(registry, setActiveOrg, CabriCodeOrgId.make("org-2"));
      await flush();
      expect(asked.at(-1)).toBe("/v1/orgs/org-2/budget-status");
      expect(registry.get(noticesAtom)).toEqual([]);

      const count = asked.length;
      unmount();
      await vi.advanceTimersByTimeAsync(1_800_000);
      expect(asked).toHaveLength(count);
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });
});

describe("the shown notice", () => {
  it("is the most pressing one, until dismissed for its status and month", () => {
    const warning = notice();
    const exceeded = notice({ budgetId: "b-me", scopeType: "user", status: "exceeded" });
    const both = [warning, exceeded];
    expect(shownBudgetNotice(both, [])).toBe(exceeded);
    const once = dismissBudgetNotice(["b-old:warning:2026-11"], exceeded);
    expect(once).toHaveLength(1);
    expect(shownBudgetNotice(both, once)).toBe(warning);
    const twice = dismissBudgetNotice(once, warning);
    expect(shownBudgetNotice(both, twice)).toBeNull();
    const worse = notice({ status: "exceeded" });
    expect(shownBudgetNotice([worse], twice)).toBe(worse);
    const nextMonth = notice({ month: "2027-01" });
    expect(shownBudgetNotice([nextMonth], twice)).toBe(nextMonth);
  });

  it("names whose budget it is, and the limit that is closer", () => {
    const text = (changes?: Partial<CabriCodeBudgetNotice>) => {
      const { title, message } = budgetNoticeText(notice(changes));
      return `${m(title)}: ${m(message)}`;
    };
    expect(text()).toBe(
      "85% of the monthly budget used: Acme used an estimated $85.50 of $100.00 this month. You can keep working.",
    );
    const tokens = { monthlyTokenLimit: 1_000, status: "exceeded" } as const;
    expect(text(tokens)).toBe(
      "Monthly budget reached: Acme used 1K of 1K tokens this month. You can keep working.",
    );
    expect(text({ ...tokens, monthlyUsdLimitMicros: null, scopeType: "user" })).toContain(
      ": You used 1K of 1K tokens",
    );
  });
});
