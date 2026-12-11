import {
  PullRequestOperationError,
  PullRequestUnavailableError,
  type PullRequestRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { SourceControlDefinitionRegistry } from "./definition.ts";
import type { makeThreadPullRequests } from "./threadPullRequests.ts";

const hostnameOf = (host: string) => host.replace(/:\d+$/u, "");

const portOf = (host: string) => host.slice(hostnameOf(host).length + 1) || "443";

const isUnavailable = Schema.is(PullRequestUnavailableError);

/** Each reference `readPortQualified` may read through. */
export const portQualifiedRoutes = <R extends PullRequestRef & { readonly host: string }>(
  reference: R,
): ReadonlyArray<R> => {
  const hostname = hostnameOf(reference.host);
  return hostname === reference.host ? [reference] : [reference, { ...reference, host: hostname }];
};

/** How both sides tell apart servers that share a hostname, each bound to its own registry. */
export function makePortQualifiedPullRequests(
  registry: Pick<SourceControlDefinitionRegistry, "findByPublicHost">,
  { webHostOf }: Pick<ReturnType<typeof makeThreadPullRequests>, "webHostOf">,
) {
  /** Whether `url` is served on the web port `host` names; its hostname may be an alias. */
  const namesSamePort = (host: string, url: string) => {
    const webHost = webHostOf(url);
    return webHost !== null && portOf(webHost) === portOf(host);
  };

  /** Whether two addresses are served on the same web port; their hostnames may be aliases. */
  const onSameWebPort = (left: string, right: string) => {
    const webHost = webHostOf(left);
    return webHost !== null && namesSamePort(webHost, right);
  };

  /** Whether `url` may replace the address of a link on `host` without losing the port it names. */
  const keepsPort = (host: string, url: string) =>
    hostnameOf(host) === host || webHostOf(url) === host;

  /**
   * Whether two servers can answer for a link: its address names a port, or its hostname is not a
   * public host's. Snapshots of these links carry `portChecked`.
   */
  const portMatters = (link: Pick<ThreadPullRequestLink, "host" | "url">) =>
    registry.findByPublicHost(link.host) === undefined || (URL.parse(link.url)?.port ?? "") !== "";

  /**
   * Whether an answer served at `url` can be about `link`. Answers to a reference known by hostname
   * alone can come from another port, and then say nothing about the link.
   */
  const mayAnswerFor = (link: Pick<ThreadPullRequestLink, "host" | "url">, url: string) => {
    const webHost = portMatters(link) ? webHostOf(link.url) : null;
    return webHost === null || namesSamePort(webHost, url);
  };

  /**
   * Orders checkouts for the pull request at `url`: first those that can be of the server on its
   * port, then those of a server known to be on another one. An SSH remote does not say its web
   * port, so it ranks with the default one. The order is otherwise kept, and nothing is dropped, as
   * a remote can use another port than the server's pages.
   */
  const checkoutsByPort = <
    Checkout extends {
      readonly repositoryIdentity?:
        | { readonly webUrl?: string; readonly locator?: { readonly remoteUrl: string } }
        | null
        | undefined;
    },
  >(
    checkouts: ReadonlyArray<Checkout>,
    link: Pick<ThreadPullRequestLink, "host" | "url">,
  ): ReadonlyArray<Checkout> => {
    const webHost = portMatters(link) ? webHostOf(link.url) : null;
    if (webHost === null) return checkouts;
    const rank = ({ repositoryIdentity }: Checkout) => {
      const remoteUrl = repositoryIdentity?.webUrl ?? repositoryIdentity?.locator?.remoteUrl;
      if (remoteUrl === undefined || !/^https?:/iu.test(remoteUrl)) {
        return ["80", "443"].includes(portOf(webHost)) ? 0 : 1;
      }
      return namesSamePort(webHost, remoteUrl) ? 0 : 2;
    };
    // Hermes has no ES2023 array methods, so sort a fresh array.
    return [...checkouts].sort((left, right) => rank(left) - rank(right));
  };

  /**
   * Reads a pull request for a reference whose host names its port, with the reference that answered.
   * Projects on some hosts, and those with SSH remotes, are known by hostname alone, so a read
   * routed that way can reach a server on another port. Its answer must name the port asked for,
   * also when it names the host by another hostname; otherwise the read fails.
   */
  const readPortQualified = <
    Ref extends PullRequestRef & { readonly host: string },
    A extends { readonly url: string },
    E,
    R,
  >(
    operation: string,
    reference: Ref,
    readAt: (reference: Ref) => Effect.Effect<A, E, R>,
  ) => {
    const read = (ref: Ref) =>
      readAt(ref).pipe(Effect.map((result) => ({ result, reference: ref })));
    const hostname = hostnameOf(reference.host);
    const byHostname = read({ ...reference, host: hostname }).pipe(
      Effect.filterOrFail(
        ({ result }) => namesSamePort(reference.host, result.url),
        () =>
          new PullRequestOperationError({
            operation,
            detail: "The host answered for a pull request on another port.",
          }),
      ),
    );
    return hostname === reference.host
      ? byHostname
      : read(reference).pipe(Effect.catchIf(isUnavailable, () => byHostname));
  };

  return {
    namesSamePort,
    onSameWebPort,
    keepsPort,
    portMatters,
    mayAnswerFor,
    checkoutsByPort,
    readPortQualified,
  };
}
