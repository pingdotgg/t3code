import * as Cloudflare from "@alchemy.run/cloudflare";

export const RelayApnsDeliveryDeadLetterQueue = Cloudflare.Queues.Queue(
  "RelayApnsDeliveryDeadLetterQueue",
);

export const RelayApnsDeliveryQueue = Cloudflare.Queues.Queue("RelayApnsDeliveryQueue");

export const RelayFcmDeliveryQueue = Cloudflare.Queues.Queue("RelayFcmDeliveryQueue");
export const RelayFcmDeliveryDeadLetterQueue = Cloudflare.Queues.Queue(
  "RelayFcmDeliveryDeadLetterQueue",
);

// Only declared by relays that run sandboxes (`RELAY_SANDBOX_WAKE_STACK`).
export const RelaySandboxEnsureQueue = Cloudflare.Queues.Queue("RelaySandboxEnsureQueue");
export const RelaySandboxEnsureDeadLetterQueue = Cloudflare.Queues.Queue(
  "RelaySandboxEnsureDeadLetterQueue",
);
