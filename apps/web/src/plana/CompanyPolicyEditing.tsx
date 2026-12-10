import { CLERK_ORG_ADMIN_ROLE, type ManagedPolicyDocument } from "@t3tools/contracts";
import { useAuth, useClerk, useOrganizationList } from "@clerk/react";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { hasCloudPublicConfig, resolveRelayClerkTokenOptions } from "../cloud/publicConfig";
import {
  ManagedPolicyEditorProvider,
  type ManagedPolicyEditor,
} from "../components/settings/managedPolicyEdit";
import {
  policyDraftSettings,
  settingForKey,
  settingForRow,
} from "../components/settings/managedPolicyEdit.logic";
import { Button } from "../components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../components/ui/select";
import { toastManager } from "../components/ui/toast";
import {
  policyDocumentProblem,
  type CompanyPolicyState,
  type ControlPlaneConnection,
} from "./companyPolicy.logic";
import {
  fetchCompanyPolicy,
  PolicyControlPlaneError,
  saveCompanyPolicy,
} from "./companyPolicyState";
import { resolvePolicyApiUrl } from "./policyApiUrl";

export interface AdminOrganization {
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
  readonly problem: string | undefined;
  readonly busy: boolean;
  readonly open: (organization: AdminOrganization, conn: ControlPlaneConnection) => Promise<void>;
  readonly close: () => void;
  readonly update: (change: (document: ManagedPolicyDocument) => ManagedPolicyDocument) => void;
  readonly save: () => Promise<void>;
}

const CompanyPolicyContext = createContext<CompanyPolicyController | null>(null);
const isPolicyControlPlaneError = Schema.is(PolicyControlPlaneError);

function useCompanyPolicy(): CompanyPolicyController {
  const controller = useContext(CompanyPolicyContext);
  if (controller === null) throw new Error("useCompanyPolicy needs CompanyPolicyEditingProvider");
  return controller;
}

/** The edit-mode controller, or null outside `CompanyPolicyEditingProvider`. */
export function useOptionalCompanyPolicy(): CompanyPolicyController | null {
  return useContext(CompanyPolicyContext);
}

function isCompanyPolicyDirty(session: CompanyPolicySession): boolean {
  return JSON.stringify(session.document) !== JSON.stringify(session.saved.document);
}

export const reportPolicyError = (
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
  const requestGeneration = useRef(0);

  const load = async (organization: AdminOrganization, conn: ControlPlaneConnection) => {
    const generation = requestGeneration.current + 1;
    requestGeneration.current = generation;
    setBusy(true);
    try {
      const saved = await fetchCompanyPolicy(conn);
      if (requestGeneration.current !== generation) return;
      setBusy(false);
      setSession({ organization, conn, saved, document: saved.document });
    } catch (error) {
      if (requestGeneration.current !== generation) return;
      setBusy(false);
      reportPolicyError(
        gt`Could not load the company policy`,
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  // A save reloads the draft when it ends, so edits made meanwhile would be lost.
  const update: CompanyPolicyController["update"] = (change) => {
    if (busy) return;
    setSession((current) =>
      current === null ? null : { ...current, document: change(current.document) },
    );
  };

  const problem = session === null ? undefined : policyDocumentProblem(session.document);

  const controller: CompanyPolicyController = {
    session,
    problem,
    busy,
    open: load,
    close: () => {
      requestGeneration.current += 1;
      setBusy(false);
      setSession(null);
    },
    update,
    save: async () => {
      if (session === null) return;
      const generation = requestGeneration.current + 1;
      requestGeneration.current = generation;
      setBusy(true);
      const { organization, conn, saved, document } = session;
      try {
        const nextSaved = await saveCompanyPolicy({
          conn,
          document,
          etag: saved.etag,
          previousAuditEntries: saved.auditEntries,
        });
        if (requestGeneration.current !== generation) return;
        setBusy(false);
        setSession({ organization, conn, saved: nextSaved, document: nextSaved.document });
        toastManager.add({
          type: "success",
          title: gt`Saved the policy for ${{ organization: organization.name }}`,
        });
      } catch (error) {
        if (requestGeneration.current !== generation) return;
        setBusy(false);
        const conflict = isPolicyControlPlaneError(error) && error.conflict === true;
        reportPolicyError(
          gt`Policy not saved`,
          error instanceof Error ? error.message : String(error),
          conflict
            ? { label: gt`Reload`, onClick: () => void load(organization, conn) }
            : undefined,
        );
      }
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

/** The organizations the signed-in user administers, and a policy service connection for each. */
export function useAdminOrganizations(apiUrl: string) {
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

  const organizations: ReadonlyArray<AdminOrganization> =
    isLoaded && isSignedIn
      ? (userMemberships.data ?? [])
          .filter((membership) => membership.role === CLERK_ORG_ADMIN_ROLE)
          .map((membership) => ({
            id: membership.organization.id,
            name: membership.organization.name,
          }))
      : [];

  const connect = (organization: AdminOrganization): ControlPlaneConnection => ({
    apiUrl,
    orgId: organization.id,
    getBearerToken: async () => {
      if (!clerk.session) return null;
      const previousOrgId = clerk.organization?.id ?? null;
      // Clerk JS ignores `organizationId` for template tokens, so temporarily activate `organization`.
      const switched = previousOrgId !== organization.id;
      if (switched) {
        await clerk.setActive({ organization: organization.id });
      }
      const restorePreviousOrg = async () => {
        if (switched && previousOrgId !== null && clerk.session) {
          await clerk.setActive({ organization: previousOrgId }).catch(() => undefined);
        }
      };
      try {
        const token = (await clerk.session?.getToken(resolveRelayClerkTokenOptions())) ?? null;
        await restorePreviousOrg();
        return token;
      } catch (error) {
        await restorePreviousOrg();
        throw error;
      }
    },
  });

  return { organizations, activeOrgId, connect };
}

function ClerkCompanyPolicyEditButton(props: { readonly apiUrl: string }): ReactNode {
  const gt = useGT();
  const controller = useCompanyPolicy();
  const { organizations, activeOrgId, connect } = useAdminOrganizations(props.apiUrl);
  if (organizations.length === 0) return null;

  const open = (organization: AdminOrganization) =>
    void controller.open(organization, connect(organization));

  const { session, problem, busy } = controller;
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
  const problem = controller?.problem;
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
