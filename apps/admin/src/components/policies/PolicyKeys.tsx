import type {
  CabriCodeOrgPolicyKeyStatus,
  CabriCodeOrgPolicyState,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";

import { callAdmin } from "../../lib/adminApi";
import { ConfirmButton } from "../ConfirmButton";
import { CopyLink } from "../CopyLink";
import { Timestamp } from "../Timestamp";
import { Badge, type Tone } from "../ui/badge";
import { Cell, EmptyRow, Table } from "../ui/table";
import { BootstrapPanel } from "./BootstrapPanel";

const COLUMNS = ["Key fingerprint", "Status", "Created", "Retired", "Revoked", ""];
const STATUS: Record<CabriCodeOrgPolicyKeyStatus, { readonly label: string; readonly tone: Tone }> =
  {
    active: { label: "Active", tone: "success" },
    retiring: { label: "Retiring", tone: "warning" },
    revoked: { label: "Revoked", tone: "neutral" },
  };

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
        <Table label="Signing keys" columns={COLUMNS}>
          {keys.length === 0 && (
            <EmptyRow columns={COLUMNS.length}>
              No signing key yet. Publishing the first policy makes one.
            </EmptyRow>
          )}
          {keys.map((key) => {
            const { label, tone } = STATUS[key.status];
            return (
              <tr key={key.id}>
                <Cell className="font-mono text-xs">{key.keyFingerprint}</Cell>
                <Cell>
                  <Badge tone={tone} dot>
                    {label}
                  </Badge>
                </Cell>
                {[key.createdAt, key.retiredAt, key.revokedAt].map((at, index) => (
                  <Cell key={COLUMNS[index + 2]} className="text-muted-foreground">
                    {at === null ? "–" : <Timestamp value={at} />}
                  </Cell>
                ))}
                <Cell className="text-right">
                  {key.status === "retiring" && !readOnly && (
                    <ConfirmButton
                      label="Revoke"
                      accessibleLabel={`Revoke key ${key.keyFingerprint}`}
                      variant="danger"
                      title={`Revoke key ${key.keyFingerprint}?`}
                      description="New bootstrap files leave this key out. A machine trusts it until it has one of those, and one that trusts only this key takes no new policy. This cannot be undone."
                      successMessage="Signing key revoked"
                      onConfirm={() => revokeKey(orgId, key.id)}
                    />
                  )}
                </Cell>
              </tr>
            );
          })}
        </Table>
      </section>
      {hasKey && <BootstrapPanel orgId={orgId} />}
    </div>
  );
}
