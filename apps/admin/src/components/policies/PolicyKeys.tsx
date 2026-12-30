import type { CabriCodeOrgPolicyState } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";

import { callAdmin } from "../../lib/adminApi";
import { ConfirmButton } from "../ConfirmButton";
import { CopyLink } from "../CopyLink";
import { KeyTable } from "../KeyTable";
import { BootstrapPanel } from "./BootstrapPanel";

export const rotateKey = (orgId: CabriCodeOrgId) =>
  callAdmin((client) => client.orgPolicy.rotateKey({ params: { orgId } }));
export const revokeKey = (orgId: CabriCodeOrgId, keyId: string) =>
  callAdmin((client) => client.orgPolicy.revokeKey({ params: { orgId, keyId } }));

export function PolicyKeys({
  orgId,
  state: { keys, policyUrl },
  readOnly,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly state: CabriCodeOrgPolicyState;
  readonly readOnly: boolean;
}) {
  const hasKey = keys.some(({ status }) => status === "active");
  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-xl border bg-card p-4 shadow-xs/5">
        <CopyLink
          label="Policy URL"
          url={policyUrl}
          hint="Machines download the signed policy here. It needs no sign-in, so anyone who knows the address can read it."
        />
      </div>
      <section aria-label="Signing keys" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-semibold">Signing keys</h2>
            <p className="max-w-prose text-xs text-muted-foreground">
              The active key signs the policy. After a rotation, deploy the new bootstrap file to
              every machine, and only then revoke the retiring key. Private keys never leave the
              server.
            </p>
          </div>
          {!readOnly && (
            <ConfirmButton
              {...(hasKey
                ? {
                    label: "Rotate signing key",
                    accessibleLabel: "Rotate signing key",
                    title: "Rotate the signing key?",
                    description:
                      "A new key signs the policy from now on. Machines that trust only the current one go on with the last policy they saved, and one without a saved copy does not start, until you deploy the new bootstrap file to them.",
                    successMessage: "Signing key rotated",
                  }
                : {
                    label: "Create signing key",
                    accessibleLabel: "Create signing key",
                    title: "Create the signing key?",
                    description:
                      "This makes the bootstrap file, so you can prepare its rollout. Publish a policy before you install it: a machine that finds none does not start.",
                    successMessage: "Signing key created",
                  })}
              onConfirm={() => rotateKey(orgId)}
            />
          )}
        </div>
        <KeyTable
          label="Signing keys"
          keys={keys}
          empty="No signing key yet. Publishing the first policy makes one."
          revoke={
            readOnly
              ? undefined
              : {
                  description:
                    "New bootstrap files leave this key out. A machine trusts it until it has one of those, and one that trusts only this key takes no new policy. This cannot be undone.",
                  successMessage: "Signing key revoked",
                  onConfirm: ({ id }) => revokeKey(orgId, id),
                }
          }
        />
      </section>
      {hasKey && <BootstrapPanel orgId={orgId} />}
    </div>
  );
}
