import type { CabriCodeOrgPolicyKeyStatus } from "@t3tools/contracts/cabricodeAdmin";

import { ConfirmButton } from "./ConfirmButton";
import { Timestamp } from "./Timestamp";
import { Badge, type Tone } from "./ui/badge";
import { Cell, EmptyRow, Table } from "./ui/table";

const COLUMNS = ["Key fingerprint", "Status", "Created", "Retired", "Revoked", ""];
const STATUS: Record<CabriCodeOrgPolicyKeyStatus, { readonly label: string; readonly tone: Tone }> =
  {
    active: { label: "Active", tone: "success" },
    retiring: { label: "Retiring", tone: "warning" },
    revoked: { label: "Revoked", tone: "neutral" },
  };

interface SigningKey {
  readonly keyFingerprint: string;
  readonly status: CabriCodeOrgPolicyKeyStatus;
  readonly createdAt: string;
  readonly retiredAt: string | null;
  readonly revokedAt: string | null;
}

export function KeyTable<Key extends SigningKey>({
  label,
  keys,
  empty,
  revoke,
}: {
  readonly label: string;
  readonly keys: ReadonlyArray<Key>;
  readonly empty: string;
  /** Without it, no key can be revoked. */
  readonly revoke:
    | {
        readonly description: string;
        readonly successMessage: string;
        readonly onConfirm: (key: Key) => Promise<unknown>;
      }
    | undefined;
}) {
  return (
    <Table label={label} columns={COLUMNS}>
      {keys.length === 0 && <EmptyRow columns={COLUMNS.length}>{empty}</EmptyRow>}
      {keys.map((key) => (
        <tr key={key.keyFingerprint}>
          <Cell className="font-mono text-xs">{key.keyFingerprint}</Cell>
          <Cell>
            <Badge tone={STATUS[key.status].tone} dot>
              {STATUS[key.status].label}
            </Badge>
          </Cell>
          {[key.createdAt, key.retiredAt, key.revokedAt].map((at, index) => (
            <Cell key={COLUMNS[index + 2]} className="text-muted-foreground">
              {at === null ? "–" : <Timestamp value={at} />}
            </Cell>
          ))}
          <Cell className="text-right">
            {revoke && key.status === "retiring" && (
              <ConfirmButton
                label="Revoke"
                accessibleLabel={`Revoke key ${key.keyFingerprint}`}
                variant="danger"
                title={`Revoke key ${key.keyFingerprint}?`}
                description={revoke.description}
                successMessage={revoke.successMessage}
                onConfirm={() => revoke.onConfirm(key)}
              />
            )}
          </Cell>
        </tr>
      ))}
    </Table>
  );
}
