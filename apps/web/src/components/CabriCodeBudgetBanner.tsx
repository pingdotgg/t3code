import { useAtomValue } from "@effect/atom-react";
import {
  budgetNoticeText,
  createBudgetStatusAtoms,
  dismissBudgetNotice,
  shownBudgetNotice,
} from "@t3tools/client-runtime/state/cabricodeBudgetStatus";
import * as Schema from "effect/Schema";
import { useGT, useLocale, useMessages } from "gt-react";
import { WalletIcon, XIcon } from "lucide-react";

import { cabricodeAccount, cloudHttpAtomRuntime, cloudRelayUrl } from "../cloud/cabricodeAccount";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";

const { noticesAtom } = createBudgetStatusAtoms(cloudHttpAtomRuntime, {
  label: "cabricode",
  relayUrl: cloudRelayUrl,
  activeOrgAtom: cabricodeAccount.activeOrgAtom,
});
const DISMISSED_KEY = "cabricode:dismissed-budget-notices";
const Dismissed = Schema.Array(Schema.String);
const NOTHING_DISMISSED: ReadonlyArray<string> = [];

/** Says that a monthly budget is nearly or wholly used up. It never holds back work. */
export function CabriCodeBudgetBanner() {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [dismissed, setDismissed] = useLocalStorage(DISMISSED_KEY, NOTHING_DISMISSED, Dismissed);
  const notice = shownBudgetNotice(useAtomValue(noticesAtom), dismissed);
  if (notice === null) return null;
  const { title, message } = budgetNoticeText(notice, locale);
  return (
    <div className="pointer-events-none fixed inset-x-0 top-[calc(var(--workspace-controls-top)+var(--workspace-topbar-height)+0.75rem)] z-40 flex justify-center px-4">
      <Alert
        role="status"
        variant={notice.status === "exceeded" ? "error" : "warning"}
        surface="glass"
        controlAlignment="first-line"
        className="pointer-events-auto max-w-xl"
      >
        <WalletIcon aria-hidden="true" />
        <AlertTitle>{m(title)}</AlertTitle>
        <AlertDescription>{m(message)}</AlertDescription>
        <AlertAction>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Dismiss budget notice`}
            onClick={() => setDismissed((current) => dismissBudgetNotice(current, notice))}
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
}
