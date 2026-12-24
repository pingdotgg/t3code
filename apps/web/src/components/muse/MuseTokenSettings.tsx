import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { museEnvironment } from "~/state/muse";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function MuseTokenSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const canManage = useAtomValue(museEnvironment.issueToken.permissionAtom(environmentId));
  const status = useEnvironmentQuery(
    canManage ? museEnvironment.tokenStatus({ environmentId, input: {} }) : null,
  );
  const issue = useAtomCommand(museEnvironment.issueToken);
  const revoke = useAtomCommand(museEnvironment.revokeToken);
  const gt = useGT();
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  if (!canManage) return null;

  const changeToken = async (generate: boolean) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    const change = generate
      ? issue({ environmentId, input: {} }).then((result) => {
          if (result._tag === "Success") setToken(result.value.token);
        })
      : revoke({ environmentId, input: {} }).then((result) => {
          if (result._tag === "Success") setToken(null);
        });
    await change.then(status.refresh).finally(() => {
      lock.current = false;
      setBusy(false);
    });
  };

  const hasToken = status.data?.createdAt != null || token !== null;
  return (
    <SettingsSection title={gt`Muse bridge`}>
      <SettingsRow
        title={gt({ context: "noun, the token for the Muse bridge" })`Bridge token`}
        description={
          status.error ??
          (hasToken
            ? gt`Regenerating replaces the current token.`
            : gt`Generate a token for the Muse worker.`)
        }
        control={
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy || status.data === null}
              onClick={() => void changeToken(true)}
            >
              {hasToken ? (
                <T context="verb, replaces the bridge token">Regenerate</T>
              ) : (
                <T context="verb, creates a bridge token">Generate</T>
              )}
            </Button>
            {hasToken && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void changeToken(false)}
              >
                <T context="verb, revokes the bridge token">Revoke</T>
              </Button>
            )}
          </div>
        }
      />
      {token !== null && (
        <SettingsRow
          title={gt`Copy your token now`}
          description={gt`This token is shown once.`}
          control={
            <div className="flex gap-2">
              <Input
                aria-label={gt`New Muse bridge token`}
                readOnly
                value={token}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button variant="outline" size="sm" onClick={() => setToken(null)}>
                <T context="verb, hides the token">Hide</T>
              </Button>
            </div>
          }
        />
      )}
    </SettingsSection>
  );
}
