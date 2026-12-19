import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, Var } from "gt-react";
import { InfoIcon } from "lucide-react";

import { EMPTY_SERVER_PROVIDERS, providersIgnoringCheckedAtAtom } from "../../state/server";
import { Alert, AlertDescription } from "../ui/alert";

const MULTIPLE_ACCOUNTS_FAQ_URL =
  "https://github.com/pingdotgg/t3code/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-provider";

const EMPTY_PROVIDERS_ATOM = Atom.make(EMPTY_SERVER_PROVIDERS);

const PROVIDER_NAMES = new Map<string, string>([
  ["codex", "Codex"],
  ["claudeAgent", "Claude"],
]);

/** Shown while adding a Claude or Codex account when the environment already has one signed in. */
export function MultipleAccountsNote({
  environmentId,
  driver,
}: {
  readonly environmentId: EnvironmentId;
  readonly driver: ProviderDriverKind;
}) {
  const providerName = PROVIDER_NAMES.get(driver);
  const hasSignedInAccount = useAtomValue(
    providerName !== undefined
      ? providersIgnoringCheckedAtAtom(environmentId)
      : EMPTY_PROVIDERS_ATOM,
    (providers) =>
      providerName !== undefined &&
      providers.some(
        (provider) => provider.driver === driver && provider.auth.status === "authenticated",
      ),
  );
  if (!hasSignedInAccount) return null;
  return (
    <Alert variant="info" role="note">
      <InfoIcon aria-hidden />
      <AlertDescription>
        <p>
          <T>
            We do not recommend managing multiple <Var>{providerName}</Var> accounts in T3 Code.{" "}
            <a
              href={MULTIPLE_ACCOUNTS_FAQ_URL}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              More info
            </a>
          </T>
        </p>
      </AlertDescription>
    </Alert>
  );
}
