import * as NodeCrypto from "node:crypto";

import { Identity, Timestamp } from "spacetimedb";
import { createModuleTestHarness, TestAuth } from "spacetimedb/server/test-utils";
import { describe, expect, it } from "vite-plus/test";

import type { AggregateRow } from "./cards.ts";
import type { Http } from "./http.ts";
import * as relayModule from "./index.ts";
import type { ApnsConfig, FcmConfig } from "./index.ts";
import spacetime, { type ActivityRow, type PushDevice } from "./schema.ts";
import {
  alertApns,
  alertFcmData,
  androidRecipient,
  deliveryAlert,
  alertFields,
  alertIsFresh,
  cardAlert,
  groupedAlert,
  groupKeys,
  sendApns,
  sendFcm,
} from "./push.ts";
import { jsonReply, pem, recordingHttp } from "./testKit.ts";

const config = {
  apns_team_id: "TEAM",
  apns_key_id: "KEY",
  apns_private_key: pem(NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey),
  apns_bundle_id: "com.example.app",
  apns_environment: "production",
  fcm_project_id: "project",
  fcm_client_email: "push@example.test",
  fcm_private_key: pem(NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey),
} as ApnsConfig & FcmConfig;

const device = (platform: string) =>
  ({
    platform,
    push_token: "device-token",
    bundle_id: "",
    aps_environment: "",
    device_id: "device",
    account_id: "account",
    app_version: "",
  }) as PushDevice;

// Answers each request with the next reply, recording the requests.
function fakeHttp(...replies: Array<[number, object]>) {
  return recordingHttp(({ url }, count) =>
    url.includes("oauth")
      ? jsonReply(200, { access_token: `access-${count}`, expires_in: 3600 })
      : jsonReply(...(replies.shift() ?? [500, {}])),
  );
}

const fcmError = (status: number, errorCode?: string) =>
  [
    status,
    {
      error: {
        status: "NOT_FOUND",
        details: errorCode ? [{ "@type": "FcmError", errorCode }] : [],
      },
    },
  ] as [number, object];

describe("sendFcm", () => {
  // Distinct times so each test mints its own access token.
  let now = 1_000_000;
  const send = (http: Http) =>
    sendFcm(http, config, device("android"), { t3_kind: "x" }, (now += 1e7));

  it("marks a token dead only when FCM says UNREGISTERED", () => {
    expect(send(fakeHttp(fcmError(404, "UNREGISTERED")).http)).toMatchObject({ dead: true });
    // A bare 404 is as likely a wrong base URL or project as a dead token.
    expect(send(fakeHttp(fcmError(404)).http)).toMatchObject({ status: 404, dead: false });
    expect(send(fakeHttp([404, {}]).http)).toMatchObject({ dead: false });
  });

  it("refreshes a revoked access token and retries once", () => {
    const { http, requests } = fakeHttp([401, {}], [200, {}]);
    expect(send(http)).toMatchObject({ status: 200, dead: false });
    const bearers = requests
      .filter((request) => request.url.includes("messages:send"))
      .map((request) => request.headers.authorization);
    expect(bearers).toHaveLength(2);
    expect(bearers[0]).not.toBe(bearers[1]);
  });
});

describe("sendApns", () => {
  const push = (http: Http, type: "alert" | "liveactivity" = "alert") =>
    sendApns(http, config, device("ios"), { token: "tok", type, priority: "10", payload: {} }, 0);

  it("marks gone and rejected tokens dead, and nothing else", () => {
    expect(push(fakeHttp([410, { reason: "Unregistered" }]).http).dead).toBe(true);
    expect(push(fakeHttp([400, { reason: "BadDeviceToken" }]).http).dead).toBe(true);
    expect(push(fakeHttp([400, { reason: "PayloadTooLarge" }]).http).dead).toBe(false);
    expect(push(fakeHttp([503, {}]).http)).toMatchObject({ status: 503, dead: false });
  });

  it("sends Live Activity updates to the liveactivity topic", () => {
    const { http, requests } = fakeHttp([200, {}]);
    push(http, "liveactivity");
    expect(requests[0]).toMatchObject({
      url: "https://api.push.apple.com/3/device/tok",
      headers: {
        "apns-push-type": "liveactivity",
        "apns-topic": "com.example.app.push-type.liveactivity",
      },
    });
    expect(requests[0]?.headers).not.toHaveProperty("apns-collapse-id");
  });

  it("collapses an alert's resends by its alert id, which fits APNs' 64 bytes", () => {
    const { http, requests } = fakeHttp([200, {}]);
    const alert = alertFields("env", {
      thread_id: "thread",
      thread_title: "Fix it",
      project_title: "t3code",
      phase: "completed",
      deep_link: "/threads/env/thread",
      updated_at: { microsSinceUnixEpoch: 1n },
    } as ActivityRow);
    sendApns(http, config, device("ios"), alertApns(device("ios"), alert), 0);
    expect(requests[0]?.headers["apns-collapse-id"]).toBe(alert.alert_id);
    expect(Buffer.byteLength(alert.alert_id)).toBe(64);
  });

  it("routes a tap under `body` and stacks alerts by thread", () => {
    const alert = alertFields("env", {
      thread_id: "thread",
      thread_title: "Fix it",
      project_title: "t3code",
      phase: "completed",
      deep_link: "/threads/env/thread",
      updated_at: { microsSinceUnixEpoch: 1n },
    } as ActivityRow);
    expect(alertApns(device("ios"), alert).payload).toEqual({
      aps: {
        alert: { title: "Fix it", body: "Done: t3code" },
        sound: "default",
        "thread-id": '["env","thread"]',
      },
      body: { environmentId: "env", threadId: "thread", deepLink: "/threads/env/thread" },
    });
    expect(alertFcmData(device("android"), alert, 0).alert_group).toBe('["env","thread"]');

    const grouped = { ...alert, alert_group: "" };
    expect(alertApns(device("ios"), grouped).payload).toMatchObject({
      aps: { "thread-id": "t3-agent-alerts" },
    });
    expect(alertFcmData(device("android"), grouped, 0)).not.toHaveProperty("alert_group");
  });

  it("uses a device's bundle id only for a build of the operator's app", () => {
    const topicFor = (bundleId: string) => {
      const { http, requests } = fakeHttp([200, {}]);
      sendApns(
        http,
        config,
        { ...device("ios"), bundle_id: bundleId },
        { token: "tok", type: "alert", priority: "10", payload: {} },
        0,
      );
      return requests[0]?.headers["apns-topic"];
    };
    expect(topicFor("com.example.app.dev")).toBe("com.example.app.dev");
    expect(topicFor("com.other.app")).toBe("com.example.app");
    expect(topicFor("com.example.application")).toBe("com.example.app");
  });
});

describe("androidRecipient", () => {
  const phone = (app_version: string) =>
    ({ device_id: "phone", account_id: "user", app_version }) as PushDevice;
  // SHA-256 of "user:phone", which the Android receiver recomputes.
  const hash = "6d11cb8c16365bd4d82136aef4cf191f7fad3a12047924930a31230fd235adbc";

  it("sends 2.4.0 and later builds a per-device account hash instead of the account id", () => {
    for (const version of ["2.4.0", "2.4.1", "2.10.0", "3.0.0"]) {
      expect(androidRecipient(phone(version))).toEqual({ device_id: "phone", user_hash: hash });
    }
  });

  it("keeps the account id for builds that only read it", () => {
    for (const version of ["2.3.9", "2.4.0-beta.1", "1.2.3", "", "dev"]) {
      expect(androidRecipient(phone(version))).toEqual({
        device_id: "phone",
        user_hash: hash,
        user_id: "user",
      });
    }
  });
});

describe("alert rules", () => {
  const minute = 60n * 1_000_000n;

  it("drops completions and failures reported over two minutes late, and nothing else", () => {
    expect(alertIsFresh("completed", 0n, 2n * minute)).toBe(true);
    expect(alertIsFresh("failed", 0n, 3n * minute)).toBe(false);
    expect(alertIsFresh("waiting_for_approval", 0n, 60n * minute)).toBe(true);
  });

  it("groups queued alerts' threads oldest first, each once", () => {
    const row = (scheduled_id: bigint, ...activity_keys: string[]) => ({
      scheduled_id,
      activity_keys,
    });
    expect(groupKeys([row(3n, "c"), row(1n, "a", "b"), row(2n, "b", "d")])).toEqual([
      "a",
      "b",
      "d",
      "c",
    ]);
  });

  it("names grouped alerts by what the agents need", () => {
    expect(groupedAlert("waiting_for_input", ["A", "B"])).toEqual({
      title: "2 agents need attention",
      body: "A, B",
    });
    expect(groupedAlert("failed", ["A", "B", "C"]).title).toBe("3 agents finished");
  });

  it("words a Live Activity's alert like a standalone one", () => {
    const row = (threadTitle: string) =>
      ({ threadTitle, phase: "waiting_for_approval", projectTitle: "t3code" }) as AggregateRow;
    expect(cardAlert([])).toBeUndefined();
    expect(cardAlert([row("A")])).toEqual({ title: "A", body: "Approval: t3code" });
    expect(cardAlert([row("A"), row("B")])?.title).toBe("2 agents need attention");
  });
});

describe("deliveryAlert", () => {
  const owner = new Identity(1n);
  const environment = new Identity(2n);
  const phone = {
    key: "phone",
    owner,
    device_id: "phone",
    account_id: "account",
    platform: "ios",
    push_token: "token",
    bundle_id: "",
    aps_environment: "",
    label: "Phone",
    updated_at: Timestamp.UNIX_EPOCH,
    live_activities_enabled: false,
    app_version: "",
    os_version: "",
  } satisfies PushDevice;

  // A phone whose account linked `env-1`, where the given threads wait for approval.
  function alertFor(threadIds: ReadonlyArray<string>) {
    const test = createModuleTestHarness(spacetime, relayModule);
    return test.withReducerTx(TestAuth.internal(), (tx) => {
      tx.db.environment.insert({
        identity: environment,
        environment_id: "env-1",
        label: "Laptop",
        online: true,
        last_seen_at: tx.timestamp,
      });
      tx.db.environment_link.insert({
        id: 0n,
        owner,
        environment,
        created_at: tx.timestamp,
        session: "",
        remote: true,
      });
      for (const threadId of threadIds) {
        tx.db.agent_activity.insert({
          key: `${environment.toHexString()}/${threadId}`,
          environment,
          thread_id: threadId,
          project_title: "t3code",
          thread_title: `Thread ${threadId}`,
          phase: "waiting_for_approval",
          headline: "",
          detail: undefined,
          model_title: "",
          deep_link: `/threads/env-1/${threadId}`,
          updated_at: tx.timestamp,
        });
      }
      return deliveryAlert(tx, phone, {
        scheduled_id: 1n,
        scheduled_at: { tag: "Interval", value: { __time_duration_micros__: 0n } },
        device_key: phone.key,
        push_token: phone.push_token,
        attempt: 1,
        kind: "attention",
        activity_keys: threadIds.map((threadId) => `${environment.toHexString()}/${threadId}`),
        alert_id: "",
      } as never);
    });
  }

  it("opens a single thread's alert on that thread", () => {
    const alert = alertFor(["t1"])!;
    expect(alert).toMatchObject({ thread_id: "t1", deep_link: "/threads/env-1/t1" });
    expect(alertApns(phone, alert).payload).toHaveProperty("body", {
      environmentId: "env-1",
      threadId: "t1",
      deepLink: "/threads/env-1/t1",
    });
  });

  // A thread on screen hides an alert for it; a grouped one must not be hidden that way.
  it("points a grouped alert at the overview, not its first thread", () => {
    const alert = alertFor(["t1", "t2"])!;
    expect(alert).toMatchObject({ thread_id: "", deep_link: "/", alert_group: "" });
    expect(alertApns(phone, alert).payload).toHaveProperty("body", { deepLink: "/" });
    expect(alertFcmData({ ...phone, platform: "android" }, alert, 0).alert_path).toBe("/");
  });
});
