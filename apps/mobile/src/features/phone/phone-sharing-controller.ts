import type { EnvironmentId, EnvironmentSharingMode } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m } from "../../i18n/forkMessages";
import type { SavedRemoteConnection } from "../../lib/connection";
import type { PhoneSharingRecord } from "../../persistence/mobile-preferences";
import { PHONE_STILL_LISTED, type PhoneSharing, VIEW_ONLY_NEEDS_UPDATE } from "./phone-sharing";

const stopUnfinished = () =>
  m(
    msg(
      "Sharing hasn't finished stopping: other devices may still have access. T3 Code tries again when this phone's server answers.",
    ),
  );

export interface PhoneSharingEffects {
  /** Resolves once saved preferences are loaded, and rejects if they can't be. */
  readonly hydrated: () => Promise<void>;
  readonly loadRecord: () => PhoneSharingRecord | null;
  /** Rejects when the record couldn't be saved. */
  readonly saveRecord: (record: PhoneSharingRecord | null) => Promise<void>;
  readonly phoneEnvironmentId: () => EnvironmentId | null;
  readonly connectionFor: (environmentId: EnvironmentId) => SavedRemoteConnection | null;
  readonly signedInAccount: () => string | null;
  /** Null when the server can't answer. Every effect here has its own deadline. */
  readonly readSharing: (connection: SavedRemoteConnection) => Promise<PhoneSharing | null>;
  /** Each returns the failure's text, or null. */
  readonly ensureRelayClient: (connection: SavedRemoteConnection) => Promise<string | null>;
  /** Idempotent, so a change that couldn't sign everyone out can run again. */
  readonly setSharingMode: (
    connection: SavedRemoteConnection,
    mode: EnvironmentSharingMode,
  ) => Promise<string | null>;
  /** Idempotent, so an unfinished stop can run again from the start. */
  readonly stopOnServer: (connection: SavedRemoteConnection) => Promise<string | null>;
  /** Null too when the account no longer lists the phone. */
  readonly deregister: (accountId: string, environmentId: EnvironmentId) => Promise<string | null>;
}

/**
 * Every change to sharing runs here, one at a time, from a record saved before the work starts,
 * so a sign-out during a share stops what it set up and `reconcile` picks up anything unfinished.
 * A stop always signs out other clients: a "failed" share may have reached the server.
 */
export function createPhoneSharingController(effects: PhoneSharingEffects) {
  let queue: Promise<unknown> = Promise.resolve();
  // A stop asked for before the record could be read, which a later task has to honour.
  let stopOwed = false;
  const honourOwedStop = async () => {
    if (!stopOwed) return;
    await markStopping();
    stopOwed = false;
  };
  const enqueue = (task: () => Promise<string | null>): Promise<string | null> => {
    const run = queue.then(async () => {
      try {
        await effects.hydrated();
        return await task();
      } catch (error) {
        return error instanceof Error ? error.message : m(msg("Couldn't update phone sharing."));
      }
    });
    queue = run;
    return run;
  };

  /**
   * The phone runs one server, so another one answering under a new id means Ubuntu was
   * reinstalled, and the old server's tunnel went with it. Only its listing can be left.
   */
  const serverReplaced = (record: PhoneSharingRecord) => {
    const current = effects.phoneEnvironmentId();
    return (
      current !== null &&
      current !== record.environmentId &&
      effects.connectionFor(record.environmentId) === null
    );
  };

  /** Works a stopping or listed record as far as it can go. Null means nothing is left to do. */
  const settle = async (): Promise<string | null> => {
    let record = effects.loadRecord();
    if (record === null || record.phase === "on") return null;
    if (record.phase === "stopping" && serverReplaced(record)) {
      record = { ...record, phase: "listed" };
      await effects.saveRecord(record);
    }
    if (record.phase === "stopping") {
      const connection = effects.connectionFor(record.environmentId);
      if (connection === null) return stopUnfinished();
      const failure = await effects.stopOnServer(connection);
      if (failure !== null) return failure;
      record = { ...record, phase: "listed" };
      await effects.saveRecord(record);
    }
    const owner = record.accountId;
    if (owner !== null) {
      if (effects.signedInAccount() !== owner) return m(PHONE_STILL_LISTED);
      if ((await effects.deregister(owner, record.environmentId)) !== null) {
        return m(PHONE_STILL_LISTED);
      }
    }
    await effects.saveRecord(null);
    return null;
  };

  /** An unreadable server counts as shared until proven otherwise: off is the claim to prove. */
  const markStopping = async () => {
    const record = effects.loadRecord();
    const environmentId = record?.environmentId ?? effects.phoneEnvironmentId();
    if (environmentId === null) return;
    if (record?.phase === "on") await effects.saveRecord({ ...record, phase: "stopping" });
    const connection = effects.connectionFor(environmentId);
    const sharing = connection === null ? null : await effects.readSharing(connection);
    const current = effects.loadRecord();
    if (current === null) {
      if (sharing === null) {
        await effects.saveRecord({ environmentId, accountId: null, phase: "stopping" });
      } else if (sharing.shared) {
        await effects.saveRecord({
          environmentId,
          accountId: sharing.cloudUserId,
          phase: "stopping",
        });
      }
    } else if (sharing?.shared === true) {
      await effects.saveRecord({
        ...current,
        accountId: sharing.cloudUserId ?? current.accountId,
        phase: "stopping",
      });
    }
  };

  return {
    /** Null when the share took; otherwise why it didn't, with its setup already undone. */
    share: (
      connection: SavedRemoteConnection,
      accountId: string,
      mode: EnvironmentSharingMode,
      link: () => Promise<string | null>,
    ) =>
      enqueue(async () => {
        await honourOwedStop();
        const unfinished = await settle();
        if (effects.loadRecord()?.phase === "stopping") return unfinished ?? stopUnfinished();
        const sharing = await effects.readSharing(connection);
        if (sharing === null) return m(msg("Couldn't check whether this phone is already shared."));
        if (sharing.shared) return m(msg("This phone is already shared."));
        if (sharing.modesUnsupported && mode === "view-only") return m(VIEW_ONLY_NEEDS_UPDATE);
        const notReady = await effects.ensureRelayClient(connection);
        if (notReady !== null) return notReady;
        // Before the link, so the first device to connect already gets this mode. A server too
        // old to store one already grants Full control, the only mode it can be asked for here.
        if (!sharing.modesUnsupported) {
          const modeFailure = await effects.setSharingMode(connection, mode);
          if (modeFailure !== null) return modeFailure;
        }
        const environmentId = connection.environmentId;
        await effects.saveRecord({ environmentId, accountId, phase: "on" });
        const failure = await link();
        if (failure === null && effects.signedInAccount() === accountId) return null;
        await effects.saveRecord({ environmentId, accountId, phase: "stopping" });
        await settle();
        return failure ?? m(msg("You signed out of T3 Connect, so this phone wasn't shared."));
      }),

    /** Between View only and Full control on a share that's already on. */
    changeMode: (connection: SavedRemoteConnection, mode: EnvironmentSharingMode) =>
      enqueue(async () => {
        await honourOwedStop();
        if (effects.loadRecord()?.phase === "stopping") return stopUnfinished();
        const sharing = await effects.readSharing(connection);
        if (sharing === null) return m(msg("Couldn't check whether this phone is shared."));
        if (!sharing.shared) return m(msg("This phone isn't shared anymore."));
        if (sharing.modesUnsupported) return m(VIEW_ONLY_NEEDS_UPDATE);
        return effects.setSharingMode(connection, mode);
      }),

    /** Off, and signing out or switching accounts. Null when nothing is left to do. */
    stop: () => {
      stopOwed = true;
      return enqueue(async () => {
        await markStopping();
        stopOwed = false;
        return settle();
      });
    },

    /**
     * Retries unfinished work. Also ends a share that a killed app left behind, either half set
     * up or still open to an account this app has since left.
     */
    reconcile: () =>
      enqueue(async () => {
        await honourOwedStop();
        const record = effects.loadRecord();
        if (record?.phase === "on") {
          const account = effects.signedInAccount();
          const connection = effects.connectionFor(record.environmentId);
          const sharing = connection === null ? null : await effects.readSharing(connection);
          if (
            (account !== null && account !== record.accountId) ||
            sharing?.shared === false ||
            serverReplaced(record)
          ) {
            await effects.saveRecord({ ...record, phase: "stopping" });
          }
        }
        return settle();
      }),

    /** Before Ubuntu is deleted: only the account's listing can outlive it. */
    release: () =>
      enqueue(async () => {
        await markStopping();
        await settle();
        const record = effects.loadRecord();
        if (record?.phase === "stopping") {
          await effects.saveRecord({ ...record, phase: "listed" });
          await settle();
        }
        return effects.loadRecord() === null ? null : m(PHONE_STILL_LISTED);
      }),

    /** Before forgetting the connection, which is the only way to reach the server. */
    stopBeforeForgetting: () =>
      enqueue(async () => {
        await markStopping();
        const failure = await settle();
        return effects.loadRecord()?.phase === "stopping" ? (failure ?? stopUnfinished()) : null;
      }),
  };
}
