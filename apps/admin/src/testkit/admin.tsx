import { network, ORIGIN } from "./window";

import type { QueryClient } from "@tanstack/react-query";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { ComponentType } from "react";
import { renderToString } from "react-dom/server";

import { AppShell } from "../components/AppShell";
import { AdminGate } from "../components/SessionGate";
import { makeQueryClient } from "../lib/queries";

export const AT = "2026-12-27T10:00:00.000Z";
export const ADA = { id: "user_ada", email: "ada@example.test" };

interface Call {
  readonly route: string;
  readonly query: Readonly<Record<string, string>>;
  readonly authorization: string | null;
  readonly body: unknown;
}
type Answers = Readonly<Record<string, (call: Call) => Response>>;

export const refusal = (tag: string, status: number, detail: string) =>
  Response.json({ _tag: tag, detail }, { status });

const overview = (scope: "instance" | "org") => ({
  scope,
  counts: {
    orgs: 1,
    users: 1,
    environments: 0,
    onlineTunnels: 0,
    activeGrants: 0,
    recentAuditEvents: 0,
  },
  recentAuditLogs: [],
});

export const asSuperadmin: Answers = {
  "GET /v1/admin/overview": () => Response.json(overview("instance")),
  "GET /v1/admin/orgs": () => Response.json({ orgs: [] }),
};
export const asOrgAdmin: Answers = {
  ...asSuperadmin,
  "GET /v1/admin/overview": () => Response.json(overview("org")),
};

/** Answers for the server at the network boundary, keyed by method and path. */
export const fakeCloud = (answers: Answers) => {
  const calls: Array<Call> = [];
  network.answer = async (request) => {
    const url = new URL(request.url);
    const text = await request.text();
    const call: Call = {
      route: `${request.method} ${url.pathname}`,
      query: Object.fromEntries(url.searchParams),
      authorization: request.headers.get("authorization"),
      body: text === "" ? null : JSON.parse(text),
    };
    if (url.origin !== ORIGIN) throw new Error(`Left the dashboard's origin: ${request.url}`);
    calls.push(call);
    const answer = answers[call.route];
    if (answer) return answer(call);
    if (call.route === "GET /api/auth/get-session") return Response.json(null);
    if (call.route === "GET /api/auth/token") return Response.json({ token: "jwt" });
    throw new Error(`No answer for ${call.route}`);
  };
  return { calls, to: (route: string) => calls.filter((call) => call.route === route) };
};

/** Renders, loads whatever the page asked for, and renders again until it asks for nothing new. */
export const settle = async (
  queryClient: QueryClient,
  render: () => string,
  rounds = 5,
): Promise<string> => {
  const html = render();
  const missing = queryClient
    .getQueryCache()
    .getAll()
    .filter(
      ({ state }) =>
        state.status === "pending" || (state.status === "success" && state.isInvalidated),
    );
  if (missing.length === 0) return html;
  if (rounds === 0) {
    throw new Error(`Never loaded: ${missing.map((query) => query.queryHash).join(", ")}`);
  }
  await Promise.allSettled(missing.map((query) => query.fetch()));
  return settle(queryClient, render, rounds - 1);
};

/** A page inside the real gate and shell, as Ada sees it. There is no DOM: it is HTML. */
export const openPage = async (url: string, page: ComponentType) => {
  const queryClient = makeQueryClient();
  // Every render here is a first mount, which would otherwise ask again after a refusal.
  queryClient.setDefaultOptions({ queries: { retry: false, retryOnMount: false } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <AdminGate user={ADA}>
          <AppShell>
            <Page />
          </AppShell>
        </AdminGate>
      </QueryClientProvider>
    ),
  });
  const Page = page;
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: new URL(url, ORIGIN).pathname,
        validateSearch: (search) => search,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  await router.load();
  const html = () =>
    settle(queryClient, () =>
      renderToString(<RouterProvider router={router as never} />).replaceAll("<!-- -->", ""),
    );
  return {
    html,
    queryClient,
    /** Runs a mutation the way `useMutation` does, with the client's own cache rules. */
    mutate: (mutationFn: () => Promise<unknown>) =>
      queryClient
        .getMutationCache()
        .build(queryClient, { mutationFn })
        .execute(undefined as never),
  };
};

/** The opening tag of the button with this accessible name. */
export const buttonTag = (html: string, name: string) =>
  html.match(/<button[^>]*>/gu)?.find((tag) => tag.includes(`aria-label="${name}"`));

/** What a submitted form sends: a list for a field ticked more than once. */
export const formOf = (values: Readonly<Record<string, string | ReadonlyArray<string>>>) => {
  const fields = new FormData();
  for (const [name, value] of Object.entries(values)) {
    for (const entry of [value].flat()) fields.append(name, entry);
  }
  return fields;
};
