import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  getProjectFaviconResourceKey,
  isProjectFaviconFallbackUrl,
} from "@t3tools/shared/projectFavicon";
import { FolderCodeIcon } from "lucide-react";
import type { ComponentType } from "react";
import { createElement, lazy, Suspense, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { projectFaviconUrlAtom, refreshProjectFaviconUrl } from "../state/assets";
import { deriveProjectIdentity } from "../projectIdentity";
import { projectIconColorClassName } from "../projectIconColors";
import { ProjectMonogram } from "./ProjectMonogram";
import { cn } from "~/lib/utils";
import { definePluginComponent } from "~/plugins/features";

const DynamicProjectIconFallback = definePluginComponent(
  "component:components/ProjectFavicon/DynamicProjectIconFallback",
  PluginOriginalDynamicProjectIconFallback,
);
export const ProjectFavicon = definePluginComponent(
  "component:components/ProjectFavicon/ProjectFavicon",
  PluginOriginalProjectFavicon,
);
const ProjectFaviconFallback = definePluginComponent(
  "component:components/ProjectFavicon/ProjectFaviconFallback",
  PluginOriginalProjectFaviconFallback,
);
const ProjectFaviconImage = definePluginComponent(
  "component:components/ProjectFavicon/ProjectFaviconImage",
  PluginOriginalProjectFaviconImage,
);

// All lucide icons load as one chunk, only once a project uses a lucide override.
const PluginOriginalLucideProjectIcon = lazy(() =>
  import("../lib/lucideIconByName").then(({ lucideIconByName }) => ({
    default: function LucideProjectIcon(props: { name: string; className: string }) {
      return createElement(lucideIconByName(props.name) ?? FolderCodeIcon, {
        className: props.className,
      });
    },
  })),
);
const LucideProjectIcon = definePluginComponent(
  "component:components/ProjectFavicon/LucideProjectIcon",
  PluginOriginalLucideProjectIcon,
);

function PluginOriginalDynamicProjectIconFallback() {
  return <FolderCodeIcon className="size-full text-inherit" />;
}

export type ProjectFaviconProject = Pick<
  EnvironmentProject,
  "environmentId" | "workspaceRoot" | "title" | "faviconPath" | "projectIcon"
>;
function PluginOriginalProjectFavicon(input: {
  project: ProjectFaviconProject;
  className?: string | undefined;
  fallbackIcon?: ComponentType<{ className?: string }> | undefined;
  /** Projects whose icon to show, in order, when this project has none. */
  fallbackProjects?: ReadonlyArray<ProjectFaviconProject>;
  /** The monogram shown when none of them has an icon. Defaults to this project's title. */
  monogramTitle?: string;
}) {
  const { project } = input;
  if (project.projectIcon?.kind === "monogram") {
    return (
      <ProjectMonogram
        text={project.projectIcon.text}
        color={project.projectIcon.color}
        className={input.className}
      />
    );
  }
  if (project.projectIcon?.kind === "emoji") {
    return (
      <ProjectFaviconFallback
        className={input.className}
        icon={FolderCodeIcon}
        emoji={project.projectIcon.emoji}
      />
    );
  }
  if (project.projectIcon?.kind === "lucide") {
    const colorClassName = projectIconColorClassName(project.projectIcon.color);
    const iconClassName = cn(
      "inline-flex size-3.5 shrink-0 items-center justify-center",
      colorClassName,
      input.className,
    );
    return (
      <span aria-hidden="true" className={iconClassName}>
        <Suspense fallback={<DynamicProjectIconFallback />}>
          <LucideProjectIcon
            name={project.projectIcon.name}
            className={cn("size-full", colorClassName)}
          />
        </Suspense>
      </span>
    );
  }
  return <AutomaticProjectFavicon {...input} />;
}

function AutomaticProjectFavicon(input: Parameters<typeof ProjectFavicon>[0]) {
  const { project } = input;
  const target = {
    environmentId: project.environmentId,
    cwd: project.workspaceRoot,
    faviconPath: project.faviconPath,
  };
  const src = useAtomValue(projectFaviconUrlAtom(target));
  const FallbackIcon = input.fallbackIcon ?? FolderCodeIcon;
  const monogramTitle = input.monogramTitle ?? project.title;

  if (!src || isProjectFaviconFallbackUrl(src)) {
    const [nextProject, ...laterProjects] = input.fallbackProjects ?? [];
    if (nextProject) {
      return (
        <ProjectFavicon
          project={nextProject}
          className={input.className}
          fallbackIcon={input.fallbackIcon}
          fallbackProjects={laterProjects}
          monogramTitle={monogramTitle}
        />
      );
    }
    return (
      <ProjectFaviconFallback
        className={input.className}
        icon={FallbackIcon}
        projectName={monogramTitle}
      />
    );
  }

  const cacheKey = getProjectFaviconResourceKey(
    project.environmentId,
    project.workspaceRoot,
    project.faviconPath,
  );

  return (
    <ProjectFaviconImage
      key={cacheKey}
      src={src}
      className={input.className}
      fallbackIcon={FallbackIcon}
      fallbackProjectName={monogramTitle}
      // An icon too large to cache inline loads from a signed URL that expires.
      onRemoteLoadError={() => refreshProjectFaviconUrl(target)}
    />
  );
}

function PluginOriginalProjectFaviconFallback({
  className,
  icon: Icon,
  emoji,
  projectName,
}: {
  readonly className?: string | undefined;
  readonly icon: ComponentType<{ className?: string }>;
  readonly emoji?: string | undefined;
  readonly projectName?: string | undefined;
}) {
  if (projectName && projectName.trim().length > 0) {
    const identity = deriveProjectIdentity(projectName);
    return (
      <ProjectMonogram text={identity.monogram} color={identity.color} className={className} />
    );
  }

  if (emoji) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex size-3.5 shrink-0 items-center justify-center leading-none [container-type:size]",
          className,
        )}
      >
        <span className="text-[length:80cqh] leading-none">{emoji}</span>
      </span>
    );
  }

  return <Icon className={cn("size-3.5 shrink-0 text-icon-muted", className)} />;
}

function PluginOriginalProjectFaviconImage({
  src,
  className,
  fallbackIcon: FallbackIcon,
  fallbackProjectName,
  onRemoteLoadError,
}: {
  readonly src: string;
  readonly className?: string | undefined;
  readonly fallbackIcon: ComponentType<{ className?: string }>;
  readonly fallbackProjectName?: string | undefined;
  readonly onRemoteLoadError: () => void;
}) {
  const [displayedSrc, setDisplayedSrc] = useState<string | null>(() =>
    src.startsWith("data:image/") ? src : null,
  );
  // One refresh per failure: a fresh URL for a file that cannot load would fail again.
  const [refreshedAfterError, setRefreshedAfterError] = useState(false);
  const isLoading = displayedSrc !== src;
  const handleLoadError = (failedSrc: string) => {
    setDisplayedSrc((currentSrc) => (currentSrc === failedSrc ? null : currentSrc));
    if (failedSrc.startsWith("data:") || refreshedAfterError) return;
    setRefreshedAfterError(true);
    onRemoteLoadError();
  };

  return (
    <>
      {displayedSrc === null ? (
        <ProjectFaviconFallback
          className={className}
          icon={FallbackIcon}
          projectName={fallbackProjectName}
        />
      ) : null}
      {displayedSrc ? (
        <img
          src={displayedSrc}
          alt=""
          className={cn("size-3.5 shrink-0 rounded-[25%] object-contain", className)}
          onError={() => handleLoadError(displayedSrc)}
        />
      ) : null}
      {isLoading ? (
        <img
          src={src}
          alt=""
          className="hidden"
          onLoad={() => {
            setDisplayedSrc(src);
            setRefreshedAfterError(false);
          }}
          onError={() => handleLoadError(src)}
        />
      ) : null}
    </>
  );
}
