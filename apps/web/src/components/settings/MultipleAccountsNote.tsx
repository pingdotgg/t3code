import { useAtomValue } from "@effect/atom-react";
import {
  hasSignedInAccount,
  MULTIPLE_ACCOUNTS_FAQ_URL,
} from "@t3tools/client-runtime/new-provider";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { T, Var } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { InlineButton } from "../ui/button";
import { providerClients } from "./providerDriverMeta";
import { SettingsNote } from "./SettingsNote";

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
    <SettingsNote>
      <p>
        <T>
          We do not recommend managing multiple{" "}
          <Var>{providerClients.get(driver)?.label ?? driver}</Var> accounts in T3 Code.{" "}
          <InlineButton
            render={<a href={MULTIPLE_ACCOUNTS_FAQ_URL} target="_blank" rel="noreferrer" />}
          >
            More info
            <ExternalLinkIcon aria-hidden className="size-3" />
          </InlineButton>
        </T>
      </p>
    </SettingsNote>
  );
}
