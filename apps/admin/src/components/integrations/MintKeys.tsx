import { useQuery } from "@tanstack/react-query";

import { callAdmin } from "../../lib/adminApi";
import { mintKeysQuery } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { KeyTable } from "../KeyTable";
import { QueryState } from "../QueryState";

export const rotateMintKey = () => callAdmin((client) => client.instanceKeysAdmin.rotateMintKey());
export const revokeMintKey = (keyId: string) =>
  callAdmin((client) => client.instanceKeysAdmin.revokeMintKey({ params: { keyId } }));

export function MintKeys() {
  const keys = useQuery(mintKeysQuery);
  return (
    <section aria-label="Mint keys" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex max-w-prose flex-col gap-1">
          <h2 className="text-base font-semibold">Mint keys</h2>
          <p className="text-xs text-muted-foreground">
            The active key signs what this cloud asks of linked machines. Rotating it interrupts
            nothing: machines learn the new key by themselves, and one that is offline does when it
            is back. The cloud signs with the new key after two minutes. Wait for that before you
            revoke the retiring key, unless it leaked.
          </p>
        </div>
        <ConfirmButton
          label="Rotate mint key"
          accessibleLabel="Rotate mint key"
          title="Rotate the mint key?"
          description="Machines trust the new key beside the current one, which becomes retiring. Nobody is disconnected, and no machine has to be linked again."
          successMessage="Mint key rotated"
          onConfirm={rotateMintKey}
        />
      </div>
      <QueryState query={keys}>
        {(rows) => (
          <KeyTable
            label="Mint keys"
            keys={rows}
            empty="There is no mint key."
            revoke={{
              description:
                "Machines stop trusting this key when they next ask for the keys, within a day at the latest. This cannot be undone.",
              successMessage: "Mint key revoked",
              onConfirm: ({ keyId }) => revokeMintKey(keyId),
            }}
          />
        )}
      </QueryState>
    </section>
  );
}
