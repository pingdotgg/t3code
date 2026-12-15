import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Duration } from "@bufbuild/protobuf/wkt";
import { file_google_protobuf_duration } from "@bufbuild/protobuf/wkt";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_v1_delivery: GenFile = fileDesc(
  "Ci50cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3YxL2RlbGl2ZXJ5LnByb3RvEh90cm9nb25haS5zY2hlZHVsZXIuc2NoZWR1bGVzLnYxIqYDCghEZWxpdmVyeRJNCgxuYXRzX21lc3NhZ2UYASABKAsyNS50cm9nb25haS5zY2hlZHVsZXIuc2NoZWR1bGVzLnYxLkRlbGl2ZXJ5Lk5hdHNNZXNzYWdlSAAawgIKC05hdHNNZXNzYWdlEhYKB3N1YmplY3QYASABKAlCBaoBAggDEiYKA3R0bBgCIAEoCzIZLmdvb2dsZS5wcm90b2J1Zi5EdXJhdGlvbhJMCgZzb3VyY2UYAyABKAsyPC50cm9nb25haS5zY2hlZHVsZXIuc2NoZWR1bGVzLnYxLkRlbGl2ZXJ5Lk5hdHNNZXNzYWdlLlNvdXJjZRp4CgZTb3VyY2USZgoTbGF0ZXN0X2Zyb21fc3ViamVjdBgBIAEoCzJHLnRyb2dvbmFpLnNjaGVkdWxlci5zY2hlZHVsZXMudjEuRGVsaXZlcnkuTmF0c01lc3NhZ2UuTGF0ZXN0RnJvbVN1YmplY3RIAEIGCgRraW5kGisKEUxhdGVzdEZyb21TdWJqZWN0EhYKB3N1YmplY3QYASABKAlCBaoBAggDQgYKBGtpbmRiCGVkaXRpb25zcOkH",
  [file_google_protobuf_duration],
);
export type Delivery = Message<"trogonai.scheduler.schedules.v1.Delivery"> & {
  kind:
    | {
        value: Delivery_NatsMessage;
        case: "natsMessage";
      }
    | { case: undefined; value?: undefined };
};
export const DeliverySchema: GenMessage<Delivery> = messageDesc(
  file_trogonai_scheduler_schedules_v1_delivery,
  0,
);
export type Delivery_NatsMessage =
  Message<"trogonai.scheduler.schedules.v1.Delivery.NatsMessage"> & {
    subject: string;
    ttl?: Duration | undefined;
    source?: Delivery_NatsMessage_Source | undefined;
  };
export const Delivery_NatsMessageSchema: GenMessage<Delivery_NatsMessage> = messageDesc(
  file_trogonai_scheduler_schedules_v1_delivery,
  0,
  0,
);
export type Delivery_NatsMessage_Source =
  Message<"trogonai.scheduler.schedules.v1.Delivery.NatsMessage.Source"> & {
    kind:
      | {
          value: Delivery_NatsMessage_LatestFromSubject;
          case: "latestFromSubject";
        }
      | { case: undefined; value?: undefined };
  };
export const Delivery_NatsMessage_SourceSchema: GenMessage<Delivery_NatsMessage_Source> =
  messageDesc(file_trogonai_scheduler_schedules_v1_delivery, 0, 0, 0);
export type Delivery_NatsMessage_LatestFromSubject =
  Message<"trogonai.scheduler.schedules.v1.Delivery.NatsMessage.LatestFromSubject"> & {
    subject: string;
  };
export const Delivery_NatsMessage_LatestFromSubjectSchema: GenMessage<Delivery_NatsMessage_LatestFromSubject> =
  messageDesc(file_trogonai_scheduler_schedules_v1_delivery, 0, 0, 1);
