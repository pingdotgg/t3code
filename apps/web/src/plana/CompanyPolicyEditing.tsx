import { CLERK_ORG_ADMIN_ROLE } from "@t3tools/contracts/plana-policy";
import { useAuth, useClerk, useOrganizationList } from "@clerk/react";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { hasCloudPublicConfig, resolveRelayClerkTokenOptions } from "../cloud/publicConfig";
import {
  ManagedPolicyEditorProvider,
  type ManagedPolicyEditor,
} from "../components/settings/managedPolicyEdit";
import { policyDraftSettings } from "../components/settings/managedPolicyEdit.logic";
import { Button } from "../components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../components/ui/select";
import { toastManager } from "../components/ui/toast";
import {
  deleteCompanySecret,
  fetchCompanyPolicy,
  policyDocumentProblem,
  saveCompanyPolicy,
  saveCompanySecret,
  settingForKey,
  settingForRow,
  type CompanyPolicyState,
  type ControlPlaneConnection,
  type SecretInput,
} from "./companyPolicy.logic";
import { resolvePolicyApiUrl } from "./policyApiUrl";

// Clerk's built-in admin role; the policy service requires it in the token.

interface AdminOrganization {
  readonly id: string;
  readonly name: string;
}

interface CompanyPolicySession {
  readonly organization: AdminOrganization;
  readonly conn: ControlPlaneConnection;
  /** What the policy service holds. */
  readonly saved: CompanyPolicyState;
  /** The admin's unsaved edit of `saved.document`. */
  readonly document: ManagedPolicyDocument;
}

interface CompanyPolicyController {
  readonly session: CompanyPolicySession | null;
  readonly busy: boolean;
  readonly open: (organization: AdminOrganization, conn: ControlPlaneConnection) => Promise<void>;
  readonly close: () => void;
  readonly update: (change: (document: ManagedPolicyDocument) => ManagedPolicyDocument) => void;
  readonly save: () => Promise<void>;
  readonly saveSecret: (secret: SecretInput) => Promise<boolean>;
  readonly deleteSecret: (name: string) => Promise<void>;
}

const CompanyPolicyContext = createContext<CompanyPolicyController | null>(null);

export function useCompanyPolicy(): CompanyPolicyController {
  const controller = useContext(CompanyPolicyContext);
  if (controller === null) throw new Error("useCompanyPolicy needs CompanyPolicyEditingProvider");
  return controller;
}

function isCompanyPolicyDirty(session: CompanyPolicySession): boolean {
  return JSON.stringify(session.document) !== JSON.stringify(session.saved.document);
}

const reportError = (
  title: string,
  description: string,
  action?: { readonly label: string; readonly onClick: () => void },
) =>
  toastManager.add({
    type: "error",
    title,
    description,
    data: { fullDescription: true },
    ...(action === undefined
      ? {}
      : { actionProps: { children: action.label, onClick: action.onClick } }),
  });

/**
 * Lets an organization admin switch Settings into editing the organization's policy, which
 * lives in Plana's policy service. Settings rows then edit the draft (see `ManagedPolicyEditor`).
 */
export function CompanyPolicyEditingProvider(props: { readonly children: ReactNode }) {
  const gt = useGT();
  const [session, setSession] = useState<CompanyPolicySession | null>(null);
  const [busy, setBusy] = useState(false);

  /** With `keep`, only secrets and history refresh: its draft, baseline and ETag stay. */
  const load = async (
    organization: AdminOrganization,
    conn: ControlPlaneConnection,
    keep?: CompanyPolicySession,
  ) => {
    setBusy(true);
    const result = await fetchCompanyPolicy(conn);
    setBusy(false);
    if (!result.ok) {
      reportError(gt`Could not load the company policy`, result.error);
      return false;
    }
    setSession({
      organization,
      conn,
      saved:
        keep === undefined
          ? result
          : {
              ...result,
              document: keep.saved.document,
              etag: keep.saved.etag,
              version: keep.saved.version,
            },
      document: keep?.document ?? result.document,
    });
    return true;
  };

  // A save or secret change reloads the draft when it ends, so edits made meanwhile would be lost.
  const update: CompanyPolicyController["update"] = (change) => {
    if (busy) return;
    setSession((current) =>
      current === null ? null : { ...current, document: change(current.document) },
    );
  };

  const controller: CompanyPolicyController = {
    session,
    busy,
    open: async (organization, conn) => {
      await load(organization, conn);
    },
    close: () => setSession(null),
    update,
    save: async () => {
      if (session === null) return;
      setBusy(true);
      const result = await saveCompanyPolicy({
        conn: session.conn,
        document: session.document,
        etag: session.saved.etag,
      });
      if (!result.ok) {
        setBusy(false);
        const { organization, conn } = session;
        reportError(
          gt`Policy not saved`,
          result.error,
          result.conflict
            ? { label: gt`Reload`, onClick: () => void load(organization, conn) }
            : undefined,
        );
        return;
      }
      if (await load(session.organization, session.conn)) {
        toastManager.add({
          type: "success",
          title: gt`Saved the policy for ${{ organization: session.organization.name }}`,
        });
      }
    },
    saveSecret: async (secret) => {
      if (session === null) return false;
      setBusy(true);
      const result = await saveCompanySecret(session.conn, secret);
      setBusy(false);
      if (!result.ok) {
        reportError(gt`Secret not saved`, result.error);
        return false;
      }
      await load(session.organization, session.conn, session);
      return true;
    },
    deleteSecret: async (name) => {
      if (session === null) return;
      setBusy(true);
      const result = await deleteCompanySecret(session.conn, name);
      setBusy(false);
      if (!result.ok) {
        reportError(gt`Secret not removed`, result.error);
        return;
      }
      await load(session.organization, session.conn, session);
    },
  };

  const editor: ManagedPolicyEditor | null =
    session === null
      ? null
      : {
          document: session.document,
          settings: policyDraftSettings(session.document),
          update,
          settingForRow,
          settingForKey,
        };

  return (
    <CompanyPolicyContext value={controller}>
      <ManagedPolicyEditorProvider value={editor}>{props.children}</ManagedPolicyEditorProvider>
    </CompanyPolicyContext>
  );
}

/** The Settings header's way in and out of editing the company policy; only admins see it. */
export function CompanyPolicyEditButton(): ReactNode {
  const apiUrl = resolvePolicyApiUrl();
  if (apiUrl === null || !hasCloudPublicConfig()) return null;
  return <ClerkCompanyPolicyEditButton apiUrl={apiUrl} />;
}

function ClerkCompanyPolicyEditButton(props: { readonly apiUrl: string }): ReactNode {
  const gt = useGT();
  const controller = useCompanyPolicy();
  const clerk = useClerk();
  const { isLoaded, isSignedIn, orgId: activeOrgId } = useAuth();
  const { userMemberships } = useOrganizationList({
    userMemberships: { infinite: true, pageSize: 100 },
  });
  const { hasNextPage, isFetching, fetchNext } = userMemberships;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pages through Clerk's membership list until every organization is loaded
  useEffect(() => {
    if (hasNextPage && !isFetching) fetchNext?.();
  }, [hasNextPage, isFetching, fetchNext]);

  if (!isLoaded || !isSignedIn) return null;
  const organizations: ReadonlyArray<AdminOrganization> = (userMemberships.data ?? [])
    .filter((membership) => membership.role === CLERK_ORG_ADMIN_ROLE)
    .map((membership) => ({ id: membership.organization.id, name: membership.organization.name }));
  if (organizations.length === 0) return null;

  const connect = (organization: AdminOrganization): ControlPlaneConnection => ({
    apiUrl: props.apiUrl,
    orgId: organization.id,
    getBearerToken: async () => {
      if (!clerk.session) return null;
      // Clerk JS ignores `organizationId` for template tokens, so the token carries the active one.
      if (clerk.organization?.id !== organization.id) {
        await clerk.setActive({ organization: organization.id });
      }
      return (await clerk.session?.getToken(resolveRelayClerkTokenOptions())) ?? null;
    },
  });
  const open = (organization: AdminOrganization) =>
    void controller.open(organization, connect(organization));

  const { session, busy } = controller;
  if (session === null) {
    const organization = organizations.find((org) => org.id === activeOrgId) ?? organizations[0]!;
    return (
      <Button size="xs" variant="outline" disabled={busy} onClick={() => open(organization)}>
        <ShieldCheckIcon className="size-3.5" />
        <span className="max-sm:sr-only">
          <T>Edit company policy</T>
        </span>
      </Button>
    );
  }

  const dirty = isCompanyPolicyDirty(session);
  const problem = policyDocumentProblem(session.document);
  return (
    <div className="flex items-center gap-1.5">
      {organizations.length > 1 ? (
        <Select
          disabled={busy || dirty}
          value={session.organization.id}
          onValueChange={(id) => {
            const organization = organizations.find((org) => org.id === id);
            if (organization) open(organization);
          }}
        >
          <SelectTrigger size="xs" aria-label={gt`Organization`}>
            <span>{session.organization.name}</span>
          </SelectTrigger>
          <SelectPopup>
            {organizations.map((org) => (
              <SelectItem key={org.id} value={org.id}>
                {org.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
      <Button size="xs" variant="ghost" disabled={busy} onClick={controller.close}>
        {dirty ? gt`Discard changes` : gt`Done`}
      </Button>
      <Button
        size="xs"
        disabled={busy || !dirty || problem !== undefined}
        onClick={() => void controller.save()}
      >
        <T>Save policy</T>
      </Button>
    </div>
  );
}

/** Says what the page is doing while the company policy is being edited. */
export function CompanyPolicyBanner(): ReactNode {
  const controller = useContext(CompanyPolicyContext);
  const session = controller?.session ?? null;
  if (session === null) return null;
  const problem = policyDocumentProblem(session.document);
  return (
    <div className="shrink-0 border-b border-info/24 bg-info/8 px-5 py-2 text-xs text-foreground">
      <T>
        Editing the policy for <Var>{session.organization.name}</Var> (version{" "}
        <Var>{session.saved.version}</Var>). Saved changes reach everyone in the organization. Rows
        the policy can't set are dimmed.
      </T>
      {problem !== undefined ? <p className="pt-1 text-destructive-foreground">{problem}</p> : null}
    </div>
  );
}
