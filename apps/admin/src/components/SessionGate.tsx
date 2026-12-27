import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { isForbidden } from "../lib/adminApi";
import { AdminContext } from "../lib/admin";
import { authClient } from "../lib/auth";
import { makeQueryClient, overviewQuery } from "../lib/queries";
import { Attribution, BrandMark } from "./Brand";
import { ErrorNotice } from "./QueryState";
import { SignIn } from "./SignIn";
import { SignOutButton } from "./SignOutButton";

interface User {
  readonly id: string;
  readonly email: string;
}

function CenteredPage({ children }: { readonly children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center gap-6 p-6">
      <BrandMark />
      {children}
      <Attribution />
    </main>
  );
}

function Loading() {
  return (
    <p role="status" className="grid min-h-dvh place-items-center text-muted-foreground">
      Loading…
    </p>
  );
}

function AccessDenied({ email }: { readonly email: string }) {
  return (
    <CenteredPage>
      <title>Access denied | CabriCode Admin</title>
      <div className="flex flex-col items-start gap-4 rounded-lg border border-border bg-panel p-5">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-lg font-semibold">Access denied</h1>
          <p className="text-muted-foreground">
            <strong className="font-medium text-foreground">{email}</strong> does not administer
            anything here. The dashboard is for superadmins and for the owners and admins of an
            organization. Ask one of them for a role, or sign in with another account.
          </p>
        </div>
        <SignOutButton />
      </div>
    </CenteredPage>
  );
}

/** Lets an admin through. The server says who is one, and it alone enforces it on every call. */
export function AdminGate({
  user,
  children,
}: {
  readonly user: User;
  readonly children: ReactNode;
}) {
  const access = useQuery(overviewQuery());
  if (isForbidden(access.error)) return <AccessDenied email={user.email} />;
  if (access.data === undefined) {
    if (access.error === null) return <Loading />;
    return (
      <CenteredPage>
        <ErrorNotice error={access.error} onRetry={() => void access.refetch()} />
        <SignOutButton />
      </CenteredPage>
    );
  }
  // Asked without an org, only a superadmin's overview spans the instance.
  const isSuperadmin = access.data.scope === "instance";
  return (
    <AdminContext value={{ userId: user.id, email: user.email, isSuperadmin }}>
      {children}
    </AdminContext>
  );
}

function SignedIn({ user, children }: { readonly user: User; readonly children: ReactNode }) {
  const [queryClient] = useState(makeQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <AdminGate user={user}>{children}</AdminGate>
    </QueryClientProvider>
  );
}

interface SessionState {
  readonly data: { readonly user: User } | null;
  readonly error: { readonly status: number } | null;
  readonly isPending: boolean;
  readonly refetch: () => unknown;
}

export function SessionGate({ children }: { readonly children: ReactNode }) {
  return <SessionView session={authClient.useSession()}>{children}</SessionView>;
}

export function SessionView({
  session,
  children,
}: {
  readonly session: SessionState;
  readonly children: ReactNode;
}) {
  if (session.data) {
    const { user } = session.data;
    // Keyed so that nothing one account loaded is ever shown to the next.
    return (
      <SignedIn key={user.id} user={user}>
        {children}
      </SignedIn>
    );
  }
  if (session.isPending) return <Loading />;
  if (session.error && session.error.status !== 401) {
    return (
      <CenteredPage>
        <ErrorNotice error={session.error} onRetry={() => void session.refetch()} />
      </CenteredPage>
    );
  }
  return <SignIn />;
}
