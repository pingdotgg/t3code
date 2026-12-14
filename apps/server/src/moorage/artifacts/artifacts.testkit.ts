import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MessageId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

export const layerPlatform = ServerConfig.layerTest(process.cwd(), {
  prefix: "moorage-artifacts-test-",
}).pipe(
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom, NodeCrypto.layer),
  ),
);

export const layerStoreMemory = ArtifactStore.layer.pipe(
  Layer.provide(MoorageDatabase.layerMemory),
  Layer.provideMerge(layerPlatform),
);

export const writeFile = Effect.fnUntraced(function* (name: string, content: string | Uint8Array) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.isAbsolute(name) ? name : path.join(baseDir, name);
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* typeof content === "string"
    ? fileSystem.writeFileString(filePath, content)
    : fileSystem.writeFile(filePath, content);
  return filePath;
});

const DRAFT = {
  kind: "picture",
  title: "Picture",
  madeBy: { type: "agent", providerInstanceId: ProviderInstanceId.make("codex") },
  madeAt: 0,
  thread: { id: ThreadId.make("thread-1"), title: "Thread one", exists: true },
  runId: RunId.make("run-1"),
  messageId: MessageId.make("message-1"),
  attachmentId: null,
  projectId: ProjectId.make("project-1"),
  repositoryKey: "github.com/acme/app",
} satisfies ArtifactStore.ArtifactDraft;

/** Keeps `content` the way a catch point does, under a source of its own. */
export const keepContent = Effect.fnUntraced(function* (
  key: string,
  content: string | Uint8Array,
  options: {
    readonly draft?: Partial<ArtifactStore.ArtifactDraft>;
    readonly name?: string;
    readonly mimeType?: string;
  } = {},
) {
  const store = yield* ArtifactStore.ArtifactStore;
  const filePath = yield* writeFile(`made/${key}`, content);
  return yield* store.keep({
    sourceKey: key,
    draft: { ...DRAFT, ...options.draft },
    file: {
      name: options.name ?? `${key}.png`,
      mimeType: options.mimeType ?? "image/png",
      staged: yield* store.stage(filePath),
    },
  });
}, Effect.scoped);
