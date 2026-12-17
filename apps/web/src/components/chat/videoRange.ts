import type { ProjectPacket } from "@t3tools/contracts";
import * as Encoding from "effect/encoding/Base64";
export type RangeRequest = (id: string, offset: number) => Promise<ProjectPacket>;
export async function readVideoRange(
  request: RangeRequest,
  video: { id: string; size: number; modified: number },
  offset: number,
  length: number,
) {
  const output = new Uint8Array(length);
  const jobs = [];
  for (let start = 0; start < length; start += 32768) {
    jobs.push(
      request(video.id, offset + start).then((packet) => {
        if (
          packet.kind !== "data" ||
          packet.size !== video.size ||
          packet.modified !== video.modified
        )
          throw new Error("File changed");
        const bytes = Encoding.decode(packet.data);
        const count = Math.min(length - start, 32768);
        if (bytes._tag === "Failure" || bytes.success.length < count)
          throw new Error("Invalid data");
        output.set(bytes.success.subarray(0, count), start);
      }),
    );
  }
  await Promise.all(jobs);
  return output.buffer;
}
