import type {
  SpaceFormLink,
  SpaceFormLinkId,
  SpaceFormLinkTarget,
} from "@t2code/contracts/spaceFormLink";
import * as Effect from "effect/Effect";

import * as FormLinks from "../FormLinks.ts";
import type { Runtime } from "./Runtime.ts";

export const make = (rt: Runtime) => {
  const { admit, run, read } = rt;
  const replaceFormLink = Effect.fn("SpacesService.replaceFormLink")(function* (
    link: SpaceFormLink,
  ) {
    const environmentId = yield* admit();
    yield* run(environmentId, () => FormLinks.replace(link));
  });
  const stopFormLink = Effect.fn("SpacesService.stopFormLink")(function* (
    target: SpaceFormLinkTarget,
  ) {
    const environmentId = yield* admit();
    yield* run(environmentId, () => FormLinks.remove(target));
  });
  const findFormLink = Effect.fn("SpacesService.findFormLink")(function* (
    target: SpaceFormLinkTarget,
  ) {
    const environmentId = yield* admit();
    return yield* read(environmentId, () => FormLinks.find(target));
  });
  const resolveFormLink = Effect.fn("SpacesService.resolveFormLink")(function* (
    linkId: SpaceFormLinkId,
  ) {
    const environmentId = yield* admit();
    return yield* read(environmentId, () => FormLinks.findById(linkId));
  });
  return { replaceFormLink, stopFormLink, findFormLink, resolveFormLink };
};
