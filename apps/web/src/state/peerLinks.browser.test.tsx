import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import {
  offersLinkedEnvironmentsAtom,
  peerLinkEnvironment,
  useLinkedEnvironments,
} from "./peerLinks";
import { environmentSummaries } from "./presentation";

type TestIdentity = { readonly environmentId: EnvironmentId; readonly label: string };
type TestPeerLink = { readonly environmentId: EnvironmentId; readonly label: string };

function mountTestIdentities(initial: ReadonlyArray<TestIdentity>) {
  const identitiesAtom = Atom.make<ReadonlyArray<TestIdentity>>(initial).pipe(Atom.keepAlive);
  const original = environmentSummaries.identitiesAtom;
  (environmentSummaries as { identitiesAtom: unknown }).identitiesAtom = identitiesAtom;
  return {
    identitiesAtom,
    [Symbol.dispose]: () => {
      (environmentSummaries as { identitiesAtom: unknown }).identitiesAtom = original;
    },
  };
}

function Harness(props: {
  readonly environmentId: EnvironmentId | null;
  readonly targetId: EnvironmentId;
}) {
  const links = useLinkedEnvironments(props.environmentId);
  return <span data-testid="label">{links.get(props.targetId) ?? "none"}</span>;
}

it("skips re-renders on unrelated catalog changes while updating linked machine labels", async () => {
  const here = EnvironmentId.make("environment");
  const linkedVm = EnvironmentId.make("linked-vm");
  const otherEnv = EnvironmentId.make("other-env");
  using testIdentities = mountTestIdentities([
    { environmentId: here, label: "Here" },
    { environmentId: linkedVm, label: "Local Linked" },
  ]);
  const linkedLinksAtom = Atom.make<
    AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<TestPeerLink> }, never>
  >(AsyncResult.success({ links: [{ environmentId: linkedVm, label: "Remote Linked" }] })).pipe(
    Atom.keepAlive,
  );
  using _names = vi.spyOn(peerLinkEnvironment, "names").mockReturnValue(linkedLinksAtom as never);
  using _refresh = vi
    .spyOn(peerLinkEnvironment, "refreshNamesLacking")
    .mockImplementation(() => undefined);

  const registry = AtomRegistry.make({
    initialValues: [[offersLinkedEnvironmentsAtom(here), true]],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };

  let renders = 0;
  await using screen = await render(
    <RegistryContext value={registry}>
      <Profiler
        id="linked-environments"
        onRender={() => {
          renders += 1;
        }}
      >
        <Harness environmentId={here} targetId={linkedVm} />
      </Profiler>
    </RegistryContext>,
  );

  await expect.element(screen.getByTestId("label")).toHaveTextContent("Local Linked");
  renders = 0;

  // Unrelated environment added, renamed, and removed.
  await act(() => {
    registry.set(testIdentities.identitiesAtom, [
      { environmentId: here, label: "Here" },
      { environmentId: linkedVm, label: "Local Linked" },
      { environmentId: otherEnv, label: "Other" },
    ]);
  });
  await act(() => {
    registry.set(testIdentities.identitiesAtom, [
      { environmentId: here, label: "Here" },
      { environmentId: linkedVm, label: "Local Linked" },
      { environmentId: otherEnv, label: "Other Renamed" },
    ]);
  });
  await act(() => {
    registry.set(testIdentities.identitiesAtom, [
      { environmentId: here, label: "Here" },
      { environmentId: linkedVm, label: "Local Linked" },
    ]);
  });
  expect(renders).toBe(0);

  // Linked machine renamed locally: updates label.
  await act(() => {
    registry.set(testIdentities.identitiesAtom, [
      { environmentId: here, label: "Here" },
      { environmentId: linkedVm, label: "Local Linked Renamed" },
    ]);
  });
  await expect.element(screen.getByTestId("label")).toHaveTextContent("Local Linked Renamed");

  // Linked machine removed from local catalog: falls back to peer link label.
  await act(() => {
    registry.set(testIdentities.identitiesAtom, [{ environmentId: here, label: "Here" }]);
  });
  await expect.element(screen.getByTestId("label")).toHaveTextContent("Remote Linked");
});

it("does not subscribe to identities when environmentId is null", async () => {
  const here = EnvironmentId.make("environment");
  const linkedVm = EnvironmentId.make("linked-vm");
  const otherEnv = EnvironmentId.make("other-env");
  using testIdentities = mountTestIdentities([{ environmentId: here, label: "Here" }]);
  const linkedLinksAtom = Atom.make<
    AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<TestPeerLink> }, never>
  >(AsyncResult.success({ links: [{ environmentId: linkedVm, label: "Remote Linked" }] })).pipe(
    Atom.keepAlive,
  );
  using _names = vi.spyOn(peerLinkEnvironment, "names").mockReturnValue(linkedLinksAtom as never);
  using _refresh = vi
    .spyOn(peerLinkEnvironment, "refreshNamesLacking")
    .mockImplementation(() => undefined);

  const registry = AtomRegistry.make({
    initialValues: [[offersLinkedEnvironmentsAtom(here), true]],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };

  let renders = 0;
  await using screen = await render(
    <RegistryContext value={registry}>
      <Profiler
        id="linked-environments-null"
        onRender={() => {
          renders += 1;
        }}
      >
        <Harness environmentId={null} targetId={linkedVm} />
      </Profiler>
    </RegistryContext>,
  );

  await expect.element(screen.getByTestId("label")).toHaveTextContent("none");
  renders = 0;

  await act(() => {
    registry.set(testIdentities.identitiesAtom, [
      { environmentId: here, label: "Here" },
      { environmentId: otherEnv, label: "Other" },
    ]);
  });
  expect(renders).toBe(0);
});
