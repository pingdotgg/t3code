import { Docker } from "@alchemy.run/docker/Docker";
import type { Credentials } from "@distilled.cloud/aws/Credentials";
import * as ec2 from "@distilled.cloud/aws/ec2";
import { Region } from "@distilled.cloud/aws/Region";
import * as Bundle from "alchemy/Bundle/Bundle";
import { deepEqual, isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import { Platform, type Main, type PlatformProps } from "alchemy/Platform";
import * as Provider from "alchemy/Provider";
import type { ScopedPlanStatusSession } from "alchemy/Report";
import { type LookupMethod, Resource } from "alchemy/Resource";
import type { ServerHost } from "alchemy/Runtime/ServerHost";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { createAlchemyTagFilters, createInternalTags, diffTags } from "alchemy/Tags";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type { AccountID } from "../Environment.ts";
import { AWSEnvironment } from "../Environment.ts";
import type { PolicyStatement } from "../IAM/Policy.ts";
import { nameTagFilter, single } from "../internal/Lookup.ts";
import { type Partition, partitionOf } from "../Partition.ts";
import type { Providers } from "../Providers.ts";
import type { RegionID } from "../Region.ts";
import {
  type Ec2HostedProps,
  type InstanceEnclaveOptions,
  type InstanceMetadataOptions,
  CONTAINER_UNIT_VERSION,
  createEc2HostRuntimeContext,
  createEc2HostedSupport,
  type Ec2HostRuntimeContext,
} from "./hosted.ts";
import type { SecurityGroupId } from "./SecurityGroup.ts";
import type { SubnetId } from "./Subnet.ts";
import type { VpcId } from "./Vpc.ts";

export type { InstanceEnclaveOptions, InstanceMetadataOptions };

export type InstanceId<ID extends string = string> = `i-${ID}`;
export const InstanceId = <ID extends string>(id: ID): ID & InstanceId<ID> =>
  `i-${id}` as ID & InstanceId<ID>;

export type InstanceArn<ID extends InstanceId = InstanceId> =
  `arn:${Partition}:ec2:${RegionID}:${AccountID}:instance/${ID}`;

export const isInstance = (value: any): value is Instance =>
  typeof value === "object" &&
  value !== null &&
  "Type" in value &&
  value.Type === "AWS.EC2.Instance";

export interface InstanceProps extends PlatformProps {
  /**
   * AMI ID to launch.
   */
  imageId: string;
  /**
   * EC2 instance type, such as `t3.micro`.
   */
  instanceType: string;
  /**
   * Optional subnet to launch into.
   */
  subnetId?: Input<SubnetId>;
  /**
   * Security groups to attach to the primary network interface.
   */
  securityGroupIds?: Input<SecurityGroupId>[];
  /**
   * Optional EC2 key pair name for SSH access. Accepts a reference such as
   * `AWS.EC2.KeyPair(...).keyName`.
   */
  keyName?: Input<string>;
  /**
   * Optional IAM instance profile name to attach at launch.
   */
  instanceProfileName?: string;
  /**
   * User data script to provide at launch time.
   * Changes force replacement — EC2 does not re-run user data on an
   * in-place update.
   *
   * Pass a `Redacted` when the script carries credentials: it is revealed
   * only when building the `RunInstances` request and compared by value,
   * so it never appears in plan output.
   */
  userData?: string | Redacted.Redacted<string>;
  /**
   * Whether to associate a public IPv4 address on launch.
   */
  associatePublicIpAddress?: boolean;
  /**
   * Optional private IPv4 address for the primary interface.
   */
  privateIpAddress?: string;
  /**
   * Optional availability zone override.
   */
  availabilityZone?: string;
  /**
   * Whether source/destination checking is enabled.
   * @default true
   */
  sourceDestCheck?: boolean;
  /**
   * Instance Metadata Service (IMDS) options, e.g. requiring IMDSv2 and
   * limiting the hop count. Applied at launch and updated in place. Unset
   * fields keep the AMI / account defaults.
   */
  metadataOptions?: InstanceMetadataOptions;
  /**
   * Enable AWS Nitro Enclaves, which also lets the instance run
   * [Nitro Sandboxes](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/amazon-ec2-nitro-sandboxes.html):
   * lightweight VMs, isolated by the Nitro hypervisor, that a VMM such as
   * Firecracker launches on the instance. Needs an instance type that
   * supports Nitro Enclaves.
   *
   * Set at launch only; changing it replaces the instance.
   */
  enclaveOptions?: InstanceEnclaveOptions;
  /**
   * User-defined tags to apply to the instance.
   */
  tags?: Record<string, string>;
  /**
   * Module entrypoint for the bundled instance program.
   * When omitted, the instance behaves as a low-level EC2 resource.
   */
  main?: string;
  /**
   * A Docker build context the instance runs as a container: built on the
   * deploying machine for the instance's architecture (Graviton types are
   * arm64), saved, and loaded into Docker on the instance, which installs
   * Docker if it has none. The image's own `CMD` runs on the host network,
   * with {@link env}. A change to the context reboots into the new image.
   * Set this or {@link main}.
   */
  context?: string;
  /**
   * The Dockerfile for {@link context}, relative to it unless absolute.
   * @default "Dockerfile"
   */
  dockerfile?: string;
  /**
   * Named export to load from `main`.
   * @default "default"
   */
  handler?: string;
  /**
   * Port exposed by the process, if any.
   * @default 3000
   */
  port?: number;
  /**
   * Additional environment variables for the hosted process. systemd loads
   * them, so keys must be shell-style names (`[A-Za-z_][A-Za-z0-9_]*`);
   * another fails the deploy.
   */
  env?: Record<string, any>;
  /**
   * Environment variables the hosted process reads from a secret store:
   * env-var name → Secrets Manager secret ARN or SSM Parameter Store
   * parameter ARN. A secret ARN may pin a version
   * (`arn:…:secret:name-AbCdEf:::versionId`), so a new version restarts the
   * process with it. Each time the process starts, the instance reads the
   * values with its own role, which is granted exactly these ARNs, into a
   * file only root can read: unlike {@link env}, they never reach the
   * assets bucket or user data. Setting it on an instance launched before
   * `secrets` existed replaces the instance.
   */
  secrets?: Record<string, string>;
  /**
   * Bundler configuration for the hosted process entrypoint. Unused
   * code is tree-shaken. `effect`, alchemy, and `@distilled.cloud` are
   * marked pure so unused parts prune more aggressively. List extra
   * packages with `pure.packages`, or disable with `pure: false`.
   */
  build?: Bundle.BundleConfig;
  /**
   * Additional managed policy ARNs for the managed instance role.
   * This can only be used when Alchemy manages the instance profile.
   */
  roleManagedPolicyArns?: string[];
}

export interface Instance extends Resource<
  "AWS.EC2.Instance",
  InstanceProps,
  {
    /**
     * The ID of the instance.
     */
    instanceId: InstanceId;
    /**
     * The Amazon Resource Name (ARN) of the instance.
     */
    instanceArn: InstanceArn;
    /**
     * The AMI ID the instance launched from.
     */
    imageId: string;
    /**
     * The instance type.
     */
    instanceType: string;
    /**
     * The current instance state.
     */
    state: string;
    /**
     * The VPC the instance belongs to, if any.
     */
    vpcId?: VpcId;
    /**
     * The subnet the instance belongs to, if any.
     */
    subnetId?: SubnetId;
    /**
     * The availability zone of the instance.
     */
    availabilityZone?: string;
    /**
     * The attached security group IDs.
     */
    securityGroupIds: string[];
    /**
     * The primary private IPv4 address.
     */
    privateIpAddress?: string;
    /**
     * The public IPv4 address, if assigned.
     */
    publicIpAddress?: string;
    /**
     * The private DNS name.
     */
    privateDnsName?: string;
    /**
     * The public DNS name, if assigned.
     */
    publicDnsName?: string;
    /**
     * HTTP URL of the hosted process
     * (`http://{publicDnsName|publicIpAddress}:{port}`).
     *
     * Set when the instance is hosted (`main` / `port`). Under
     * `alchemy dev` the emulator's public address is
     * `{instanceId}.localhost.floci.io`, which resolves to 127.0.0.1
     * and is served by a per-port host-routing mux — reading `url`
     * instead of interpolating `publicIpAddress` is what makes the
     * instance reachable from the host. On AWS this is the public
     * IP/DNS and the process port.
     */
    url?: string;
    /**
     * The key pair name used for SSH access.
     */
    keyName?: string;
    /**
     * The IAM instance profile ARN attached to the instance, if any.
     */
    instanceProfileArn?: string;
    /**
     * The IAM instance profile ID attached to the instance, if any.
     */
    instanceProfileId?: string;
    /**
     * The IAM instance profile name attached to the instance, if known.
     */
    instanceProfileName?: string;
    /**
     * Whether source/destination checking is enabled.
     */
    sourceDestCheck?: boolean;
    /**
     * The Instance Metadata Service options in effect on the instance.
     */
    metadataOptions?: InstanceMetadataOptions;
    /**
     * Whether Nitro Enclaves (and so Nitro Sandboxes) are enabled.
     */
    enclaveOptions?: InstanceEnclaveOptions;
    /**
     * When the instance was launched.
     */
    launchTime?: string;
    /**
     * Current tags on the instance.
     */
    tags: Record<string, string>;
    /**
     * Role attached by the hosted runtime, if any.
     */
    roleArn?: string;
    /**
     * Role name attached by the hosted runtime, if any.
     */
    roleName?: string;
    /**
     * Inline policy name used for bindings/runtime sync, if any.
     */
    policyName?: string;
    /**
     * Whether the role/profile were created and owned by Alchemy.
     */
    managedIam?: boolean;
    /**
     * Deterministic runtime unit name for hosted instances.
     */
    runtimeUnitName?: string;
    /**
     * Asset prefix for hosted bundles and env files.
     */
    assetPrefix?: string;
    /**
     * Bundle hash for hosted instances.
     */
    code?: {
      hash: string;
      /**
       * Version of the systemd unit a container instance was launched with.
       */
      unit?: number;
      /**
       * Version of the setup step that reads `secrets`, if the instance's
       * unit has one.
       */
      secrets?: number;
    };
  },
  {
    /** Environment variables injected into the hosted instance runtime. */
    env?: Record<string, any>;
    /** IAM policy statements attached to the instance profile role. */
    policyStatements?: PolicyStatement[];
  },
  Providers,
  InstanceLookup
> {}

/**
 * Props for {@link Instance.lookup}: find an instance this stack doesn't
 * manage, in the ambient account and region.
 */
export type InstanceLookup =
  | {
      /** The id of the existing instance. */
      instanceId: string;
    }
  | {
      /** The value of its `Name` tag; fails when several running instances share it. */
      name: string;
    };

export type InstanceServices = ServerHost | Credentials | Region | AWSEnvironment;

export type InstanceShape = Main<InstanceServices>;

export type InstanceRuntimeContext = Ec2HostRuntimeContext;

/**
 * An EC2 instance that can either act as a low-level compute primitive or run
 * a bundled long-lived Effect program directly on the machine.
 * ### Launching Instances
 * **Example:** Basic Instance
 * ```typescript
 * const instance = yield* AWS.EC2.Instance("AppInstance", {
 *   imageId: AWS.EC2.amazonLinux2023(),
 *   instanceType: "t3.micro",
 *   subnetId: subnet.subnetId,
 * });
 * ```
 *
 * **Example:** Require IMDSv2
 * A hop limit of 1 keeps containers on the host from reaching the
 * instance role's credentials. Changes apply in place.
 * ```typescript
 * const instance = yield* AWS.EC2.Instance("AppInstance", {
 *   imageId: AWS.EC2.amazonLinux2023(),
 *   instanceType: "t3.micro",
 *   metadataOptions: {
 *     httpTokens: "required",
 *     httpPutResponseHopLimit: 1,
 *   },
 * });
 * ```
 *
 * ### Nitro Sandboxes
 * **Example:** Instance that runs Nitro Sandboxes
 * Enable Nitro Enclaves on a supported instance type, then launch each
 * sandbox on the instance with Firecracker.
 * ```typescript
 * const host = yield* AWS.EC2.Instance("SandboxHost", {
 *   imageId: AWS.EC2.amazonLinux2023(),
 *   instanceType: "m6i.xlarge",
 *   enclaveOptions: { enabled: true },
 * });
 * ```
 *
 * ### Hosting Processes
 * **Example:** HTTP Server on an Instance
 * ```typescript
 * const api = yield* Effect.gen(function* () {
 *   yield* Http.serve(
 *     HttpServerResponse.json({ ok: true }),
 *   );
 *
 *   return {
 *     main: import.meta.url,
 *     imageId: AWS.EC2.amazonLinux2023(),
 *     instanceType: "t3.small",
 *     subnetId: subnet.subnetId,
 *     securityGroupIds: [securityGroup.groupId],
 *     associatePublicIpAddress: true,
 *     port: 3000,
 *   };
 * }).pipe(
 *   Effect.provide(AWS.EC2.HttpServer),
 *   AWS.EC2.Instance("ApiInstance"),
 * );
 * ```
 *
 * ### Bundling & Tree-shaking
 * `main` is bundled with rolldown at deploy time. Unused code is
 * tree-shaken. `effect`, alchemy, and `@distilled.cloud` are marked
 * pure so unused parts prune more aggressively. Your app is not
 * marked pure.
 *
 * **Example:** Mark additional packages as pure
 * Only list packages with no top-level side effects.
 * ```typescript
 * {
 *   main: import.meta.url,
 *   build: {
 *     pure: { packages: ["my-lib", "@my-scope/*"] },
 *   },
 * }
 * ```
 *
 * **Example:** Turn it off
 * ```typescript
 * {
 *   main: import.meta.url,
 *   build: { pure: false },
 * }
 * ```
 *
 * ### Running a container
 * **Example:** A Dockerfile build, run with Docker on the instance
 * ```typescript
 * const worker = yield* AWS.EC2.Instance("Worker", {
 *   imageId: AWS.EC2.amazonLinux2023(),
 *   instanceType: "t4g.small",
 *   context: "./worker",
 * });
 * ```
 *
 * ### Reading secrets from Secrets Manager
 * `env` values land in the assets bucket. `secrets` names where a value
 * is instead, and the instance reads it with its own role each time the
 * process starts.
 *
 * **Example:** An API key from Secrets Manager
 * ```typescript
 * const apiKey = yield* AWS.SecretsManager.Secret("ApiKey", {
 *   secretString: Redacted.make("sk_live_…"),
 * });
 * const worker = yield* AWS.EC2.Instance("Worker", {
 *   main: "./src/worker.ts",
 *   imageId: AWS.EC2.amazonLinux2023(),
 *   instanceType: "t3.small",
 *   secrets: { API_KEY: apiKey.secretArn },
 * });
 * ```
 *
 * ### Looking up an existing instance
 * `Instance.lookup` references an instance Alchemy doesn't manage (created in the
 * console or by another stack), found by `instanceId` or its `Name` tag. It is read during
 * plan/deploy and never created, updated or deleted.
 *
 * **Example:** Register an existing instance with a target group
 * ```typescript
 * const bastion = AWS.EC2.Instance.lookup({ name: "bastion" });
 * const instanceId = bastion.instanceId;
 * ```
 *
 * @resource
 */
export const Instance: Platform<Instance, InstanceServices, InstanceShape, InstanceRuntimeContext> &
  LookupMethod<Instance> = Platform("AWS.EC2.Instance", {
  createRuntimeContext: createEc2HostRuntimeContext("AWS.EC2.Instance"),
});

export const InstanceProvider = () =>
  Provider.effect(
    Instance,
    Effect.gen(function* () {
      const stack = yield* Stack;
      const stage = yield* Stage;
      const fs = yield* FileSystem.FileSystem;
      const virtualEntryPlugin = yield* Bundle.virtualEntryPlugin;

      const toInstanceArn = (instanceId: InstanceId) =>
        AWSEnvironment.current.pipe(
          Effect.map(
            (env) =>
              `arn:${partitionOf(env.region)}:ec2:${env.region}:${env.accountId}:instance/${instanceId}` as InstanceArn,
          ),
        );

      const hosted = createEc2HostedSupport({
        stackName: stack.name,
        stage,
        fs,
        virtualEntryPlugin,
        resourceType: "EC2.Instance",
        docker: yield* Docker,
      });

      const isPendingInstanceProfileError = (error: unknown) => {
        const tag = (error as { _tag?: string })?._tag;
        if (tag === "InvalidIAMInstanceProfile.NotFound" || tag === "InvalidParameterValue") {
          return true;
        }
        if (tag !== "UnknownAwsError") {
          return false;
        }
        const unknown = error as {
          code?: string;
          message?: string;
          body?: {
            message?: string;
            Message?: string;
          };
        };
        const message = unknown.message ?? unknown.body?.message ?? unknown.body?.Message ?? "";
        return (
          unknown.code === "InvalidParameterValue" &&
          message.includes("iamInstanceProfile.name") &&
          message.includes("Invalid IAM Instance Profile name")
        );
      };

      const isPendingInstanceLookupError = (error: unknown) => {
        const tag = (error as { _tag?: string })?._tag;
        return error instanceof InstanceNotFound || tag === "InvalidInstanceID.NotFound";
      };

      const toTagRecord = (tags?: Array<{ Key?: string; Value?: string }>) =>
        Object.fromEntries(
          (tags ?? [])
            .filter((tag): tag is { Key: string; Value: string } =>
              Boolean(tag.Key && tag.Value !== undefined),
            )
            .map((tag) => [tag.Key, tag.Value]),
        );

      const publicHost = (instance: ec2.Instance) =>
        instance.PublicDnsName || instance.PublicIpAddress;

      const hostedListenPort = (props: { main?: unknown; port?: number }) =>
        props.main !== undefined || props.port !== undefined ? (props.port ?? 3000) : undefined;

      const instanceUrl = (instance: ec2.Instance, port?: number) => {
        const host = publicHost(instance);
        if (!host || port === undefined) return undefined;
        return `http://${host}:${port}`;
      };

      const portFromUrl = (url?: string) => {
        if (!url) return undefined;
        try {
          const parsed = new URL(url);
          return parsed.port ? Number(parsed.port) : undefined;
        } catch {
          return undefined;
        }
      };

      const toAttributes = Effect.fn(function* (instance: ec2.Instance, port?: number) {
        return {
          instanceId: instance.InstanceId as InstanceId,
          instanceArn: yield* toInstanceArn(instance.InstanceId as InstanceId),
          imageId: instance.ImageId!,
          instanceType: String(instance.InstanceType ?? ""),
          state: instance.State?.Name ?? "unknown",
          vpcId: instance.VpcId as VpcId | undefined,
          subnetId: instance.SubnetId as SubnetId | undefined,
          availabilityZone: instance.Placement?.AvailabilityZone,
          securityGroupIds: (instance.SecurityGroups ?? [])
            .map((group) => group.GroupId)
            .filter((value): value is string => Boolean(value)),
          privateIpAddress: instance.PrivateIpAddress,
          publicIpAddress: instance.PublicIpAddress,
          privateDnsName: instance.PrivateDnsName,
          publicDnsName: instance.PublicDnsName,
          url: instanceUrl(instance, port),
          keyName: instance.KeyName,
          instanceProfileArn: instance.IamInstanceProfile?.Arn,
          instanceProfileId: instance.IamInstanceProfile?.Id,
          instanceProfileName: undefined,
          sourceDestCheck: instance.SourceDestCheck,
          metadataOptions: instance.MetadataOptions
            ? {
                httpTokens: instance.MetadataOptions.HttpTokens as
                  | InstanceMetadataOptions["httpTokens"]
                  | undefined,
                httpPutResponseHopLimit: instance.MetadataOptions.HttpPutResponseHopLimit,
                httpEndpoint: instance.MetadataOptions.HttpEndpoint as
                  | InstanceMetadataOptions["httpEndpoint"]
                  | undefined,
                httpProtocolIpv6: instance.MetadataOptions.HttpProtocolIpv6 as
                  | InstanceMetadataOptions["httpProtocolIpv6"]
                  | undefined,
                instanceMetadataTags: instance.MetadataOptions.InstanceMetadataTags as
                  | InstanceMetadataOptions["instanceMetadataTags"]
                  | undefined,
              }
            : undefined,
          enclaveOptions: instance.EnclaveOptions
            ? { enabled: instance.EnclaveOptions.Enabled ?? false }
            : undefined,
          launchTime:
            instance.LaunchTime instanceof Date
              ? instance.LaunchTime.toISOString()
              : (instance.LaunchTime as string | undefined),
          tags: toTagRecord(instance.Tags),
        } satisfies Instance["Attributes"];
      });

      const describeInstance = (instanceId: string) =>
        ec2
          .describeInstances({
            InstanceIds: [instanceId],
          })
          .pipe(
            Effect.map(
              (result) =>
                (result.Reservations ?? []).flatMap(
                  (reservation) => reservation.Instances ?? [],
                )[0],
            ),
            Effect.flatMap((instance) =>
              instance
                ? Effect.succeed(instance)
                : Effect.fail(new InstanceNotFound({ instanceId })),
            ),
          );

      // Generation-scoped recovery lookup: instances are branded with the
      // engine's per-generation instance id (`alchemy::instance`) on top of
      // the stack/stage/id ownership tags. An interrupted create resumes with
      // the same generation id, so it still recovers its own orphan — while a
      // replacement's create phase runs under a freshly minted generation id
      // and can never re-adopt the old generation's live instance that the
      // cleanup phase is about to terminate.
      const findInstanceByTags = Effect.fn(function* (id: string, generation: string) {
        const filters = [
          ...(yield* createAlchemyTagFilters(id)),
          { Name: "tag:alchemy::instance", Values: [generation] },
        ];
        return yield* ec2.describeInstances
          .items({
            Filters: filters,
          })
          .pipe(
            Stream.flatMap((reservation) => Stream.fromArray(reservation.Instances ?? [])),
            Stream.filter((instance) => {
              const state = instance.State?.Name;
              return (
                state === "pending" ||
                state === "running" ||
                state === "stopping" ||
                state === "stopped"
              );
            }),
            Stream.runCollect,
            Effect.map(
              (instances) =>
                [...instances].sort((a, b) => {
                  const aTime =
                    a.LaunchTime instanceof Date
                      ? a.LaunchTime.getTime()
                      : Date.parse(String(a.LaunchTime ?? 0));
                  const bTime =
                    b.LaunchTime instanceof Date
                      ? b.LaunchTime.getTime()
                      : Date.parse(String(b.LaunchTime ?? 0));
                  return bTime - aTime;
                })[0],
            ),
          );
      });

      const waitForState = Effect.fn(function* ({
        instanceId,
        states,
        session,
      }: {
        instanceId: string;
        states: string[];
        session: Pick<ScopedPlanStatusSession, "note">;
      }) {
        return yield* describeInstance(instanceId).pipe(
          Effect.tap((instance) =>
            session.note(
              `Waiting for instance ${instanceId}: ${instance.State?.Name ?? "unknown"}`,
            ),
          ),
          Effect.filterOrFail(
            (instance) => states.includes(instance.State?.Name ?? ""),
            (instance) =>
              new InstanceStateMismatch({
                instanceId,
                actual: instance.State?.Name ?? "unknown",
                expected: states,
              }),
          ),
          Effect.retry({
            while: (error) =>
              error instanceof InstanceStateMismatch || isPendingInstanceLookupError(error),
            schedule: Schedule.max([Schedule.exponential("250 millis"), Schedule.recurs(8)]),
          }),
        );
      });

      const waitForDeleted = Effect.fn(function* ({
        instanceId,
        session,
      }: {
        instanceId: string;
        session: Pick<ScopedPlanStatusSession, "note">;
      }) {
        yield* describeInstance(instanceId).pipe(
          Effect.tap((instance) =>
            session.note(
              `Waiting for instance deletion ${instanceId}: ${instance.State?.Name ?? "unknown"}`,
            ),
          ),
          Effect.flatMap((instance) =>
            instance.State?.Name === "terminated"
              ? Effect.undefined
              : Effect.fail(new InstanceStillExists({ instanceId })),
          ),
          Effect.retry({
            while: (error) => error instanceof InstanceStillExists,
            // Termination (shutting-down -> terminated) can take a couple of
            // minutes; the prior ~64s budget timed out intermittently.
            schedule: Schedule.max([Schedule.spaced("5 seconds"), Schedule.recurs(48)]),
          }),
          Effect.catchTags({
            "InvalidInstanceID.NotFound": () => Effect.void,
            InstanceNotFound: () => Effect.void,
          }),
        );
      });

      const resolvedSecurityGroups = (groups?: InstanceProps["securityGroupIds"]) =>
        hosted.normalizeSecurityGroups(groups as string[] | undefined);

      const buildRunInstancesRequest = (
        news: InstanceProps,
        runtime: {
          userData?: string;
          instanceProfileName?: string;
        },
        tags: Record<string, string>,
        clientToken: string,
      ): ec2.RunInstancesRequest => ({
        ...hosted.buildLaunchTemplateData(
          {
            imageId: news.imageId,
            instanceType: news.instanceType,
            keyName: news.keyName as string | undefined,
            subnetId: news.subnetId as string | undefined,
            securityGroupIds: news.securityGroupIds as string[] | undefined,
            associatePublicIpAddress: news.associatePublicIpAddress,
            privateIpAddress: news.privateIpAddress,
            availabilityZone: news.availabilityZone,
            metadataOptions: news.metadataOptions,
            enclaveOptions: news.enclaveOptions,
            tags,
          },
          runtime,
        ),
        MinCount: 1,
        MaxCount: 1,
        ClientToken: clientToken,
      });

      return {
        stables: ["instanceId", "instanceArn", "vpcId", "subnetId"],
        list: () =>
          Effect.gen(function* () {
            // describeInstances paginates; each page nests instances under
            // Reservations[].Instances[]. Enumerate every non-terminated
            // instance in the ambient account/region.
            const instances = yield* ec2.describeInstances.pages({}).pipe(
              Stream.runCollect,
              Effect.map((chunk) =>
                Array.from(chunk).flatMap((page) =>
                  (page.Reservations ?? []).flatMap((reservation) => reservation.Instances ?? []),
                ),
              ),
            );
            return yield* Effect.forEach(
              instances.filter((instance) => instance.State?.Name !== "terminated"),
              (instance) => toAttributes(instance),
            );
          }),
        diff: Effect.fn(function* ({ id, news, olds, output }) {
          const raw = news as unknown as Record<string, unknown>;
          // Launch-time properties cannot be mutated in place. Check them
          // even when OTHER props are still unresolved Outputs (e.g.
          // `userData` interpolating an ECR Image URI that's being rebuilt):
          // bailing on `isResolved(news)` lets the engine default the change
          // to `update`, which keeps the same instance ID and never re-runs
          // user data. An unresolved replace-trigger is itself a replacement
          // — the upstream's new value is unknown at plan time, so we can't
          // prove the launch config didn't change.
          const launchConfigChanged = (next: unknown, prev: unknown) =>
            !isResolved(next) || prev !== next;
          // `Redacted` userData decoded from state is a fresh object, so it
          // must be compared by value rather than by reference.
          const userDataChanged =
            !isResolved(raw.userData) || !deepEqual(raw.userData, olds.userData);
          const hostModeChanged =
            Boolean(olds.main || olds.context) !== Boolean(raw.main || raw.context);
          // User data installs the unit once, so a different container unit
          // (or a switch between program and container) needs a new instance.
          const containerUnitChanged =
            output?.code !== undefined &&
            output.code.unit !== (raw.context !== undefined ? CONTAINER_UNIT_VERSION : undefined);
          // A unit installed before `secrets` existed can't read them.
          const secretsUnitMissing =
            output?.code !== undefined &&
            output.code.secrets === undefined &&
            (!isResolved(raw.secrets) ||
              Object.keys((raw.secrets as Record<string, string> | undefined) ?? {}).length > 0);
          if (
            hostModeChanged ||
            containerUnitChanged ||
            secretsUnitMissing ||
            launchConfigChanged(raw.imageId, olds.imageId) ||
            launchConfigChanged(raw.subnetId, olds.subnetId) ||
            launchConfigChanged(raw.keyName, olds.keyName) ||
            launchConfigChanged(raw.instanceProfileName, olds.instanceProfileName) ||
            userDataChanged ||
            launchConfigChanged(raw.associatePublicIpAddress, olds.associatePublicIpAddress) ||
            launchConfigChanged(raw.privateIpAddress, olds.privateIpAddress) ||
            launchConfigChanged(raw.availabilityZone, olds.availabilityZone) ||
            !isResolved(raw.enclaveOptions) ||
            (olds.enclaveOptions?.enabled ?? false) !==
              ((raw.enclaveOptions as InstanceEnclaveOptions | undefined)?.enabled ?? false)
          ) {
            // A primary private IP cannot belong to two instances in the
            // same subnet. An omitted subnet may still resolve to that subnet.
            const reusesFixedPrivateIp =
              raw.privateIpAddress !== undefined &&
              (output?.privateIpAddress ?? olds.privateIpAddress) === raw.privateIpAddress &&
              (raw.subnetId === undefined || (output?.subnetId ?? olds.subnetId) === raw.subnetId);
            return reusesFixedPrivateIp
              ? ({ action: "replace", deleteFirst: true } as const)
              : ({ action: "replace" } as const);
          }
          // The hosted bundle hash must participate in planning even while
          // OTHER props are unresolved Outputs (an `imageId` AMI lookup, a
          // subnet reference): a content-only edit changes no prop at all,
          // so bailing on full resolution silently no-ops the update. The
          // content inputs are plain — gate on THEM, not on the whole bag
          // (the same isResolved-defeats-content-diff bug the MicroVM image
          // diff had).
          const contentInputs = {
            main: raw.main,
            context: raw.context,
            dockerfile: raw.dockerfile,
            instanceType: raw.instanceType,
            handler: raw.handler,
            build: raw.build,
            port: raw.port,
            // `isExternal` chooses the bundler entry (raw file vs virtual
            // `export default` wrapper). Omitting it here re-bundles an
            // external program as an Effect entrypoint and fails the plan
            // with MISSING_EXPORT when the source has no default export.
            isExternal: raw.isExternal,
          };
          if (
            isResolved(contentInputs) &&
            (contentInputs.main !== undefined || contentInputs.context !== undefined) &&
            output?.code?.hash
          ) {
            const hash = yield* hosted.programHash(id, contentInputs as unknown as Ec2HostedProps);
            if (hash !== output.code.hash) {
              return {
                action: "update",
                stables: ["instanceId", "instanceArn", "vpcId", "subnetId"],
              } as const;
            }
          }
          if (!isResolved(news)) return;

          if (
            olds.instanceType !== news.instanceType ||
            olds.sourceDestCheck !== news.sourceDestCheck ||
            !deepEqual(olds.metadataOptions ?? {}, news.metadataOptions ?? {}) ||
            olds.main !== news.main ||
            olds.context !== news.context ||
            olds.dockerfile !== news.dockerfile ||
            olds.handler !== news.handler ||
            olds.port !== news.port ||
            !deepEqual(olds.env ?? {}, news.env ?? {}) ||
            !deepEqual(olds.secrets ?? {}, news.secrets ?? {}) ||
            !deepEqual(olds.build ?? {}, news.build ?? {}) ||
            !deepEqual(olds.roleManagedPolicyArns ?? [], news.roleManagedPolicyArns ?? []) ||
            !deepEqual(
              resolvedSecurityGroups(olds.securityGroupIds),
              resolvedSecurityGroups(news.securityGroupIds),
            ) ||
            !deepEqual(olds.tags ?? {}, news.tags ?? {})
          ) {
            return {
              action: "update",
              stables: ["instanceId", "instanceArn", "vpcId", "subnetId"],
            } as const;
          }

          // Content-only changes were already handled by the resolved-subset
          // bundle-hash check above.
        }),
        lookup: Effect.fn(function* (props) {
          const instance =
            "instanceId" in props
              ? yield* describeInstance(props.instanceId).pipe(
                  Effect.catchTags({
                    "InvalidInstanceID.NotFound": () => Effect.undefined,
                    InstanceNotFound: () => Effect.undefined,
                  }),
                )
              : yield* single(
                  "AWS.EC2.Instance",
                  `Name=${props.name}`,
                  (yield* ec2.describeInstances({
                    Filters: [nameTagFilter(props.name)],
                  })).Reservations?.flatMap((r) => r.Instances ?? []).filter(
                    (i) => i.State?.Name !== "terminated",
                  ) ?? [],
                  (i) => i.InstanceId,
                );
          return instance && instance.State?.Name !== "terminated"
            ? yield* toAttributes(instance)
            : undefined;
        }),
        read: Effect.fn(function* ({ id, instanceId, output }) {
          const instance = output?.instanceId
            ? yield* describeInstance(output.instanceId).pipe(
                Effect.catchTags({
                  "InvalidInstanceID.NotFound": () => Effect.undefined,
                  InstanceNotFound: () => Effect.undefined,
                }),
              )
            : yield* findInstanceByTags(id, instanceId);
          // A terminated instance is a tombstone EC2 keeps listing for a
          // while; report it as missing, as reconcile does.
          return instance && instance.State?.Name !== "terminated"
            ? {
                ...(yield* toAttributes(instance, portFromUrl(output?.url))),
                instanceProfileName: output?.instanceProfileName,
                roleArn: output?.roleArn,
                roleName: output?.roleName,
                policyName: output?.policyName,
                managedIam: output?.managedIam,
                runtimeUnitName: output?.runtimeUnitName,
                assetPrefix: output?.assetPrefix,
                code: output?.code,
              }
            : undefined;
        }),
        reconcile: Effect.fn(function* ({
          id,
          instanceId: generation,
          news,
          output,
          bindings,
          session,
        }) {
          const desiredTags = {
            ...(yield* createInternalTags(id)),
            // Generation brand consumed by the recovery lookup above.
            "alchemy::instance": generation,
            ...news.tags,
          };
          const runtime = yield* hosted.resolveHostedRuntime({
            id,
            news: {
              ...news,
              userData:
                news.userData === undefined || typeof news.userData === "string"
                  ? news.userData
                  : Redacted.value(news.userData),
            },
            bindings,
            output,
          });

          // Observe — try the cached instanceId first, then fall back to the
          // alchemy-tag search for recovery from interrupted creates. EC2
          // assigns instance IDs server-side so we always read the live
          // record before deciding whether to launch a new one.
          let instance: ec2.Instance | undefined = output?.instanceId
            ? yield* describeInstance(output.instanceId).pipe(
                Effect.catchTags({
                  "InvalidInstanceID.NotFound": () => Effect.undefined,
                  InstanceNotFound: () => Effect.undefined,
                }),
              )
            : yield* findInstanceByTags(id, generation);

          // A terminated instance is a tombstone; treat as missing so we
          // launch a fresh one.
          if (instance && instance.State?.Name === "terminated") {
            instance = undefined;
          }

          // Ensure — RunInstances when no live instance was observed. The
          // initial sourceDestCheck is set here because RunInstances itself
          // doesn't accept it. The ClientToken is this generation plus the
          // last instance it launched, so a launch retried after a lost reply
          // returns the first instance, and a relaunch after the instance was
          // terminated sends a new token.
          // A fresh launch already boots the current bundle and env, so the
          // hosted-runtime reboot below is only for an instance that existed.
          const launchedNow = instance === undefined;
          if (instance === undefined) {
            const launch = (previous: string) =>
              ec2
                .runInstances(
                  buildRunInstancesRequest(news, runtime, desiredTags, `${generation}-${previous}`),
                )
                .pipe(
                  Effect.retry({
                    while: isPendingInstanceProfileError,
                    schedule: Schedule.max([
                      Schedule.exponential("500 millis"),
                      Schedule.recurs(8),
                    ]),
                  }),
                );
            let launched = (yield* launch(output?.instanceId ?? "initial")).Instances?.[0];
            // A used token returns the instance it first launched, even once
            // that instance is terminated (its reply was lost and it was then
            // terminated outside the stack). Launch again under a token keyed
            // on that instance.
            if (launched?.InstanceId && isTerminating(launched)) {
              launched = (yield* launch(launched.InstanceId)).Instances?.[0];
            }
            const newInstanceId = launched?.InstanceId as InstanceId | undefined;
            if (!newInstanceId || isTerminating(launched!)) {
              return yield* new InstanceLaunchFailed({
                id,
                message: newInstanceId
                  ? `RunInstances returned ${launched?.State?.Name} instance ${newInstanceId}`
                  : "RunInstances returned no instance ID",
              });
            }
            yield* session.note(newInstanceId);
            instance = yield* waitForState({
              instanceId: newInstanceId,
              states: ["running"],
              session,
            });
            if (news.sourceDestCheck !== undefined) {
              yield* ec2.modifyInstanceAttribute({
                InstanceId: newInstanceId,
                SourceDestCheck: { Value: news.sourceDestCheck },
              });
            }
          }

          const instanceId = instance.InstanceId as InstanceId;
          let restarted = launchedNow;

          // Sync security groups — observed primary-ENI groups vs desired.
          const observedSecurityGroups = (instance.SecurityGroups ?? [])
            .map((g) => g.GroupId)
            .filter((g): g is string => Boolean(g));
          const desiredSecurityGroups = resolvedSecurityGroups(news.securityGroupIds);
          if (
            desiredSecurityGroups &&
            desiredSecurityGroups.length > 0 &&
            JSON.stringify([...observedSecurityGroups].sort()) !==
              JSON.stringify([...desiredSecurityGroups].sort())
          ) {
            yield* ec2.modifyInstanceAttribute({
              InstanceId: instanceId,
              Groups: desiredSecurityGroups,
            });
          }

          // Sync source/dest check — observed flag vs desired (default true).
          const desiredSourceDestCheck = news.sourceDestCheck ?? true;
          if ((instance.SourceDestCheck ?? true) !== desiredSourceDestCheck) {
            yield* ec2.modifyInstanceAttribute({
              InstanceId: instanceId,
              SourceDestCheck: { Value: desiredSourceDestCheck },
            });
          }

          // Sync metadata options — only the fields the user set, against
          // the observed IMDS config. Unset fields keep whatever is live.
          const desiredMetadata = news.metadataOptions ?? {};
          const metadataMatches = (observed: ec2.InstanceMetadataOptionsResponse = {}) =>
            (desiredMetadata.httpTokens ?? observed.HttpTokens) === observed.HttpTokens &&
            (desiredMetadata.httpPutResponseHopLimit ?? observed.HttpPutResponseHopLimit) ===
              observed.HttpPutResponseHopLimit &&
            (desiredMetadata.httpEndpoint ?? observed.HttpEndpoint) === observed.HttpEndpoint &&
            (desiredMetadata.httpProtocolIpv6 ?? observed.HttpProtocolIpv6) ===
              observed.HttpProtocolIpv6 &&
            (desiredMetadata.instanceMetadataTags ?? observed.InstanceMetadataTags) ===
              observed.InstanceMetadataTags;
          if (!metadataMatches(instance.MetadataOptions)) {
            yield* ec2.modifyInstanceMetadataOptions({
              InstanceId: instanceId,
              HttpTokens: desiredMetadata.httpTokens,
              HttpPutResponseHopLimit: desiredMetadata.httpPutResponseHopLimit,
              HttpEndpoint: desiredMetadata.httpEndpoint,
              HttpProtocolIpv6: desiredMetadata.httpProtocolIpv6,
              InstanceMetadataTags: desiredMetadata.instanceMetadataTags,
            });
            // DescribeInstances lags the modify; wait for the new options so
            // the returned attributes reflect them.
            yield* describeInstance(instanceId).pipe(
              Effect.repeat({
                until: (observed) =>
                  observed.MetadataOptions?.State === "applied" &&
                  metadataMatches(observed.MetadataOptions),
                schedule: Schedule.spaced("2 seconds"),
                times: 15,
              }),
            );
          }

          // Sync instance type — observed type vs desired. Type changes need
          // the instance stopped, then we restart it if it was running.
          if (news.instanceType && String(instance.InstanceType ?? "") !== news.instanceType) {
            const wasRunning = instance.State?.Name === "running";
            if (wasRunning) {
              yield* ec2.stopInstances({ InstanceIds: [instanceId] });
              yield* waitForState({
                instanceId,
                states: ["stopped"],
                session,
              });
            }
            yield* ec2.modifyInstanceAttribute({
              InstanceId: instanceId,
              InstanceType: {
                Value: news.instanceType as ec2.InstanceType,
              },
            });
            if (wasRunning) {
              yield* ec2.startInstances({ InstanceIds: [instanceId] });
              yield* waitForState({
                instanceId,
                states: ["running"],
                session,
              });
              restarted = true;
            }
          }

          // Sync tags — observed cloud tags vs desired.
          const currentTags = Object.fromEntries(
            (instance.Tags ?? [])
              .filter((t): t is { Key: string; Value: string } =>
                Boolean(t.Key && t.Value !== undefined),
              )
              .map((t) => [t.Key, t.Value]),
          ) as Record<string, string>;
          const { removed, upsert } = diffTags(currentTags, desiredTags);
          if (removed.length > 0) {
            yield* ec2.deleteTags({
              Resources: [instanceId],
              Tags: removed.map((key) => ({ Key: key })),
            });
          }
          if (upsert.length > 0) {
            yield* ec2.createTags({
              Resources: [instanceId],
              Tags: upsert,
            });
          }

          // Hosted-runtime reboot — picks up new bundle/env without an
          // explicit instance-type cycle. Skip if the type-change path
          // already restarted us.
          if ((news.main || news.context) && !restarted) {
            yield* ec2.rebootInstances({ InstanceIds: [instanceId] });
            yield* waitForState({
              instanceId,
              states: ["running"],
              session,
            });
          }

          // Re-read final state so attributes reflect the post-sync cloud.
          const final = yield* describeInstance(instanceId);
          return {
            ...(yield* toAttributes(final, hostedListenPort(news))),
            instanceProfileName: runtime.instanceProfileName ?? output?.instanceProfileName,
            roleArn: runtime.roleArn ?? output?.roleArn,
            roleName: runtime.roleName ?? output?.roleName,
            policyName: runtime.policyName ?? output?.policyName,
            managedIam: runtime.managedIam ?? output?.managedIam,
            runtimeUnitName: runtime.runtimeUnitName ?? output?.runtimeUnitName,
            assetPrefix: runtime.assetPrefix ?? output?.assetPrefix,
            code: runtime.code ?? output?.code,
          };
        }),
        delete: Effect.fn(function* ({ output, session }) {
          yield* ec2
            .terminateInstances({
              InstanceIds: [output.instanceId],
            })
            .pipe(Effect.catchTag("InvalidInstanceID.NotFound", () => Effect.void));
          yield* waitForDeleted({
            instanceId: output.instanceId,
            session,
          });

          yield* hosted.cleanupHostedRuntime({ output });
        }),
      };
    }),
  );

const isTerminating = (instance: ec2.Instance) =>
  instance.State?.Name === "shutting-down" || instance.State?.Name === "terminated";

class InstanceLaunchFailed extends Data.TaggedError("InstanceLaunchFailed")<{
  id: string;
  message: string;
}> {}

class InstanceNotFound extends Data.TaggedError("InstanceNotFound")<{
  instanceId: string;
}> {}

class InstanceStillExists extends Data.TaggedError("InstanceStillExists")<{
  instanceId: string;
}> {}

class InstanceStateMismatch extends Data.TaggedError("InstanceStateMismatch")<{
  instanceId: string;
  actual: string;
  expected: string[];
}> {}
