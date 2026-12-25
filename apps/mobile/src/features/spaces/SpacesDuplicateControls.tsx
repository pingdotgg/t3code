import { useGT } from "gt-react-native";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { copyTitle } from "@t2code/client-runtime/spaces";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpaceMutationId,
  type SpaceId,
  type SpacePageId,
  type SpacePageSummary,
} from "@t2code/contracts/spaces";
import * as Cause from "effect/Cause";
import { useContext, useState } from "react";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { spacesEnvironment, useSpacesReadAccess } from "../../state/spaces";
import { useAtomCommand } from "../../state/use-atom-command";
import { pageDuplicateAvailable, pageDuplicateInput } from "./pageCopy";

const failureText = (cause: unknown) => (cause instanceof Error ? cause.message : "");

/** Copies a page through the server (saved revision, receipted) and returns the copy, or null after telling the user why not. */
export function useDuplicateSpacePage(environmentId: EnvironmentId) {
  const gt = useGT();

  const registry = useContext(RegistryContext);
  const duplicate = useAtomCommand(spacesEnvironment.duplicatePage, { reportFailure: false });
  return async (input: {
    readonly pageId: SpacePageId;
    readonly title: string;
    readonly includeSubpages: boolean;
    readonly destinationSpaceId?: SpaceId;
  }): Promise<SpacePageSummary | null> => {
    const fail = (description: string) => {
      Dialog.alert(gt`Couldn’t duplicate the page`, description || undefined);
      return null;
    };
    const read = await executeAtomQuery(
      registry,
      spacesEnvironment.page({ environmentId, input: { environmentId, pageId: input.pageId } }),
      { refresh: true, reportFailure: false },
    );
    if (read._tag !== "Success") return fail(failureText(Cause.squash(read.cause)));
    const result = await duplicate({
      environmentId,
      input: pageDuplicateInput({
        environmentId,
        mutationId: SpaceMutationId.make(uuidv4()),
        receiptEpoch: read.value.mutationAdmission.epoch,
        ...input,
      }),
    });
    if (result._tag !== "Success")
      return isAtomCommandInterrupted(result)
        ? null
        : fail(failureText(squashAtomCommandFailure(result)));
    if (result.value.status !== "saved")
      return fail(gt`The page changed while copying. Try again.`);
    return result.value.page;
  };
}

/** Duplicate actions for an open page; absent when the server cannot duplicate, the page is in Trash or it is a database row. */
export function SpacesDuplicateControls(props: {
  readonly environmentId: EnvironmentId;
  readonly page: SpacePageSummary;
  readonly disabled: boolean;
}) {
  const gt = useGT();

  const { environmentId, page } = props;
  const navigation = useNavigation();
  const access = useSpacesReadAccess(environmentId);
  const allowed = useAtomValue(spacesEnvironment.duplicatePage.permissionAtom(environmentId));
  const duplicatePage = useDuplicateSpacePage(environmentId);
  const [busy, setBusy] = useState(false);
  if (!pageDuplicateAvailable(access.capability) || page.trash || page.row) return null;
  const maxTitleBytes = access.capability?.limits.maxTitleBytes ?? 512;
  const run = async (includeSubpages: boolean) => {
    setBusy(true);
    const copy = await duplicatePage({
      pageId: page.id,
      includeSubpages,
      title: copyTitle(
        page.title || gt`Untitled page`,
        (base) => gt`${{ title: base }} (copy)`,
        maxTitleBytes,
      ),
    });
    setBusy(false);
    if (copy)
      navigation.dispatch(
        StackActions.push("SpacesPage", {
          environmentId,
          spaceId: copy.spaceId,
          pageId: copy.id,
        }),
      );
  };
  const unavailable = props.disabled || busy || !allowed || access.availability !== "writable";
  return (
    <>
      <ControlPill
        variant="pill"
        label={gt`Duplicate page`}
        disabled={unavailable}
        onPress={() => void run(true)}
      />
      <ControlPill
        variant="pill"
        label={gt`Duplicate without sub-pages`}
        disabled={unavailable}
        onPress={() => void run(false)}
      />
    </>
  );
}
