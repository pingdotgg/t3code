import { useAtomValue } from "@effect/atom-react";
import {
  hasSignedInAccount,
  MULTIPLE_ACCOUNTS_FAQ_URL,
} from "@t3tools/client-runtime/new-provider";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { T, Var } from "gt-react";
import { InfoIcon } from "lucide-react";

import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { InlineButton } from "../ui/button";
import { providerClients } from "./providerDriverMeta";

/** Shown while adding a Claude or Codex account when the environment already has one signed in. */
export function MultipleAccountsNote({
  environmentId,
  driver,
}: {
  readonly environmentId: EnvironmentId;
  readonly driver: ProviderDriverKind;
}) {
  const show = useAtomValue(providersIgnoringCheckedAtAtom(environmentId), (providers) =>
    hasSignedInAccount([{ providers }], driver),
  );
  if (!show) return null;
  return (
    <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
      <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span>
        <T>
          We do not recommend managing multiple{" "}
          <Var>{providerClients.get(driver)?.label ?? driver}</Var> accounts in T3 Code.{" "}
          <InlineButton
            render={<a href={MULTIPLE_ACCOUNTS_FAQ_URL} target="_blank" rel="noreferrer" />}
          >
            More info
          </InlineButton>
        </T>
      </span>
    </p>
  );
}
