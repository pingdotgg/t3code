import type { CabriCodeAdminIssueScope } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeIssueScopeKey, type CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { Link, useNavigate } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";

import { callAdmin } from "../../lib/adminApi";
import { text } from "../../lib/formFields";
import type { ScopeParams } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { FormDialog } from "../FormDialog";
import { Badge } from "../ui/badge";
import { Field, Input, NameField } from "../ui/field";

export const createScope = (orgId: CabriCodeOrgId, fields: FormData) =>
  callAdmin((client) =>
    client.issueConfig.createScope({
      params: { orgId },
      payload: {
        key: CabriCodeIssueScopeKey.make(text(fields, "key").toUpperCase()),
        name: text(fields, "name"),
      },
    }),
  );

export const updateScope = (
  params: ScopeParams,
  payload: { readonly name: string } | { readonly archived: boolean },
) => callAdmin((client) => client.issueConfig.updateScope({ params, payload }));

export function CreateScope({ orgId }: { readonly orgId: CabriCodeOrgId }) {
  const navigate = useNavigate();
  return (
    <FormDialog
      label="Create scope"
      icon={<PlusIcon aria-hidden />}
      variant="primary"
      title="Create scope"
      description="Its key starts the name of every issue in it, as in WEB-12. It can never change, and no other scope on this instance can have the same one, in any organization."
      successMessage="Scope created"
      onSubmit={(fields) => createScope(orgId, fields)}
      onSaved={({ key }) => void navigate({ to: "/issues", search: { org: orgId, scope: key } })}
    >
      <Field label="Key (permanent)">
        <Input
          name="key"
          className="font-mono uppercase placeholder:normal-case"
          required
          maxLength={16}
          pattern="[A-Za-z][A-Za-z0-9_]*"
          title="A letter, then letters, digits and underscores"
          autoComplete="off"
        />
      </Field>
      <NameField />
    </FormDialog>
  );
}

export function ScopeActions({
  params,
  scope,
}: {
  readonly params: ScopeParams;
  readonly scope: CabriCodeAdminIssueScope;
}) {
  if (scope.archivedAt !== null) {
    return (
      <ConfirmButton
        label="Unarchive"
        accessibleLabel={`Unarchive ${scope.key}`}
        title={`Unarchive ${scope.key}?`}
        description="Its issues and its configuration can be changed again."
        successMessage="Scope unarchived"
        onConfirm={() => updateScope(params, { archived: false })}
      />
    );
  }
  return (
    <div className="flex shrink-0 gap-2">
      <FormDialog
        label="Rename"
        accessibleLabel={`Rename ${scope.key}`}
        size="sm"
        title={`Rename ${scope.key}`}
        description="The key stays the same, so links to its issues keep working."
        successMessage="Scope renamed"
        onSubmit={(fields) => updateScope(params, { name: text(fields, "name") })}
      >
        <NameField defaultValue={scope.name} />
      </FormDialog>
      <ConfirmButton
        label="Archive"
        accessibleLabel={`Archive ${scope.key}`}
        variant="danger"
        title={`Archive ${scope.key}?`}
        description="Its issues become read-only: nobody can create, edit or comment on them. Nothing is deleted, and you can unarchive it to allow changes again."
        successMessage="Scope archived"
        onConfirm={() => updateScope(params, { archived: true })}
      />
    </div>
  );
}

export function ScopeList({
  scopes,
}: {
  readonly scopes: ReadonlyArray<CabriCodeAdminIssueScope>;
}) {
  return (
    <ul
      aria-label="Issue scopes"
      className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs/5"
    >
      {scopes.length === 0 && (
        <li className="px-3 py-8 text-center text-muted-foreground">There is no scope yet.</li>
      )}
      {scopes.map((scope) => (
        <li key={scope.id}>
          <Link
            to="/issues"
            search={{ scope: scope.key }}
            className="flex flex-col gap-1 px-4 py-3 transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:bg-accent"
          >
            <span className="flex items-center justify-between gap-3">
              <span className="truncate font-medium">{scope.name}</span>
              <Badge tone={scope.archivedAt === null ? "success" : "neutral"}>
                {scope.archivedAt === null ? "Active" : "Archived"}
              </Badge>
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              <span className="font-mono">{scope.key}</span>, {scope.issueCount}{" "}
              {scope.issueCount === 1 ? "issue" : "issues"}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
