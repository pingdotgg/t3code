/**
 * The budgets of the CabriCode cloud that cover the signed-in person and are nearly or wholly used
 * up. They only tell: no client may hold back work because of one.
 */
import type {
  CabriCodeActiveOrgState,
  CabriCodeBudgetNotice,
} from "@t3tools/contracts/cabricodeCloud";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { makeCloudClient, signedInTarget } from "./cabricodeCloudClient.ts";

const POLL_INTERVAL = "10 minutes";
const NONE: ReadonlyArray<CabriCodeBudgetNotice> = [];

export function createBudgetStatusAtoms<R, E, OrgError>(
  runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>,
  options: {
    readonly label: string;
    readonly relayUrl: () => string;
    readonly activeOrgAtom: Atom.Atom<AsyncResult.AsyncResult<CabriCodeActiveOrgState, OrgError>>;
  },
) {
  const { label, relayUrl } = options;
  // Polled as well, so that a first read that failed offline is made up for.
  const activeOrgAtom = options.activeOrgAtom.pipe(Atom.withRefresh(POLL_INTERVAL));
  // One atom per account and org: a refresh keeps the last answer, which must not outlive either.
  const statusAtom = Atom.family((accountId: string) =>
    Atom.family((orgId: CabriCodeActiveOrgState["organizations"][number]["id"]) =>
      runtime
        .atom((get) =>
          Effect.gen(function* () {
            const target = yield* signedInTarget(relayUrl(), get(managedRelaySessionAtom));
            const client = yield* makeCloudClient(target.relayUrl, target.sessionJwt);
            return (yield* client.budgetsClient.status({ params: { orgId } })).budgets;
          }),
        )
        .pipe(
          Atom.withRefresh(POLL_INTERVAL),
          Atom.withLabel(`${label}:budget-status:${accountId}:${orgId}`),
        ),
    ),
  );
  /** Polls while something shows it. Empty while signed out, without an org, or not yet known. */
  const noticesAtom = Atom.make((get) => {
    const accountId = get(managedRelaySessionAtom)?.accountId;
    if (accountId === undefined) return NONE;
    const orgId = Option.getOrNull(AsyncResult.value(get(activeOrgAtom)))?.activeOrganizationId;
    if (orgId == null) return NONE;
    return Option.getOrElse(AsyncResult.value(get(statusAtom(accountId)(orgId))), () => NONE);
  }).pipe(Atom.withLabel(`${label}:budget-notices`));
  return { noticesAtom };
}

const dismissalKey = ({ budgetId, status, month }: CabriCodeBudgetNotice) =>
  `${budgetId}:${status}:${month}`;

/** The most pressing notice that was not dismissed. One at a time, so banners never pile up. */
export const shownBudgetNotice = (
  notices: ReadonlyArray<CabriCodeBudgetNotice>,
  dismissed: ReadonlyArray<string>,
): CabriCodeBudgetNotice | null =>
  notices
    .filter((notice) => !dismissed.includes(dismissalKey(notice)))
    .sort(
      (left, right) =>
        Number(right.status === "exceeded") - Number(left.status === "exceeded") ||
        right.percentUsed - left.percentUsed,
    )[0] ?? null;

/** What to remember once `notice` is dismissed: until its status or the month changes. */
export const dismissBudgetNotice = (
  dismissed: ReadonlyArray<string>,
  notice: CabriCodeBudgetNotice,
): ReadonlyArray<string> => [
  // Months that are over never come back, so the list stays short.
  ...new Set([
    ...dismissed.filter((key) => key.endsWith(`:${notice.month}`)),
    dismissalKey(notice),
  ]),
];

/** To be resolved by the client. `locale` is for the numbers. */
export function budgetNoticeText(notice: CabriCodeBudgetNotice, locale?: string) {
  const { currentUsdMicros, currentTokens, monthlyUsdLimitMicros, monthlyTokenLimit } = notice;
  const byCost =
    monthlyUsdLimitMicros !== null &&
    (monthlyTokenLimit === null ||
      currentUsdMicros / monthlyUsdLimitMicros >= currentTokens / monthlyTokenLimit);
  const [spent, limit] = byCost
    ? [currentUsdMicros, monthlyUsdLimitMicros].map((micros) => formatUsd(micros / 1e6, locale))
    : [currentTokens, monthlyTokenLimit ?? 0].map((tokens) => formatTokens(tokens, locale));
  const name = notice.scopeLabel;
  const mine = notice.scopeType === "user";
  return {
    title:
      notice.status === "exceeded"
        ? msg("Monthly budget reached")
        : msg`${{ percent: notice.percentUsed }}% of the monthly budget used`,
    message: byCost
      ? mine
        ? msg`You used an estimated ${{ spent }} of ${{ limit }} this month. You can keep working.`
        : msg`${{ name }} used an estimated ${{ spent }} of ${{ limit }} this month. You can keep working.`
      : mine
        ? msg`You used ${{ spent }} of ${{ limit }} tokens this month. You can keep working.`
        : msg`${{ name }} used ${{ spent }} of ${{ limit }} tokens this month. You can keep working.`,
  };
}
