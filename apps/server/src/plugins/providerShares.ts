import * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import * as CursorSdk from "@t3tools/provider-cursor/server/CursorSdk";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as CursorSdkLoader from "@t3tools/provider-cursor/server/sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ManagedProvider from "@t3tools/provider-core/server/managedProvider";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Shell from "@t3tools/shared/shell";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpProtocol from "effect-acp/protocol";
import * as EffectArray from "effect/Array";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Channel from "effect/Channel";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Observability from "effect/observability";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Contracts from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ProviderPreparation from "@t3tools/plugin-api/provider-preparation";
import * as ProviderPluginRelease from "@t3tools/plugin-api/release";
import { providerNodeShareKeys, makeProviderHostShares } from "@t3tools/plugin-api/sharing";

const providerNodeModules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/provider-preparation": ProviderPreparation,
  "@t3tools/plugin-api/release": ProviderPluginRelease,
  "effect/Effect": Effect,
  "effect/Schema": Schema,
  "@effect/platform-node/NodeServices": NodeServices,
  "@t3tools/provider-acp/server/AcpSessionRuntime": AcpSessionRuntime,
  "@t3tools/provider-core/server/IdAllocator": IdAllocator,
  "@t3tools/provider-core/server/McpProviderSessions": McpProviderSessions,
  "@t3tools/provider-core/server/ProviderAdapter": ProviderAdapter,
  "@t3tools/provider-core/server/ProviderContinuationRequests": ProviderContinuationRequests,
  "@t3tools/provider-core/server/ProviderEventLoggers": ProviderEventLoggers,
  "@t3tools/provider-core/server/ProviderHost": ProviderHost,
  "@t3tools/provider-core/server/ProviderLatestVersions": ProviderLatestVersions,
  "@t3tools/provider-core/server/managedProvider": ManagedProvider,
  "@t3tools/shared/AgentScope": AgentScope,
  "@t3tools/shared/HostProcess": HostProcess,
  "@t3tools/shared/shell": Shell,
  "effect-acp/client": EffectAcpClient,
  "effect-acp/protocol": EffectAcpProtocol,
  "@t3tools/provider-cursor/server/CursorAgentSdk": CursorAgentSdk,
  "@t3tools/provider-cursor/server/CursorSdk": CursorSdk,
  "@t3tools/provider-cursor/server/CursorUsageAccounts": CursorUsageAccounts,
  "@t3tools/provider-cursor/server/sdk": CursorSdkLoader,
  "effect/Array": EffectArray,
  "effect/Cache": Cache,
  "effect/Cause": Cause,
  "effect/Channel": Channel,
  "effect/Clock": Clock,
  "effect/Config": Config,
  "effect/Context": Context,
  "effect/DateTime": DateTime,
  "effect/Deferred": Deferred,
  "effect/Duration": Duration,
  "effect/Equal": Equal,
  "effect/Exit": Exit,
  "effect/Fiber": Fiber,
  "effect/FileSystem": FileSystem,
  "effect/Layer": Layer,
  "effect/Option": Option,
  "effect/Path": Path,
  "effect/PlatformError": PlatformError,
  "effect/Predicate": Predicate,
  "effect/Queue": Queue,
  "effect/Random": Random,
  "effect/Ref": Ref,
  "effect/References": References,
  "effect/Result": Result,
  "effect/SchemaAST": SchemaAST,
  "effect/SchemaGetter": SchemaGetter,
  "effect/SchemaIssue": SchemaIssue,
  "effect/SchemaTransformation": SchemaTransformation,
  "effect/Scope": Scope,
  "effect/Semaphore": Semaphore,
  "effect/Stream": Stream,
  "effect/SubscriptionRef": SubscriptionRef,
  "effect/Tracer": Tracer,
  "effect/crypto/SecureRandom": SecureRandom,
  "effect/http/HttpClient": HttpClient,
  "effect/http/HttpClientRequest": HttpClientRequest,
  "effect/http/HttpClientResponse": HttpClientResponse,
  "effect/observability": Observability,
  "effect/process/ChildProcess": ChildProcess,
  "effect/process/ChildProcessSpawner": ChildProcessSpawner,
} satisfies Record<(typeof providerNodeShareKeys)[number], object>;

export const providerNodeShares = makeProviderHostShares(providerNodeModules);
