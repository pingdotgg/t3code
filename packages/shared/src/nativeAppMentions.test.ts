import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  formatNativeAppMention,
  parseNativeAppMention,
  collectNativeAppMentions,
} from "./nativeAppMentions.ts";
import { projectComposerContextForProvider } from "./composerContextReferences.ts";

describe("native application mentions", () => {
  it.each([
    { name: "Helium", bundleId: "net.imput.helium", launchPath: "/Applications/Helium.app" },
    {
      name: "Calculator",
      bundleId: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
      launchPath: "shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
    },
    {
      name: "Helium Browser",
      bundleId: "helium.desktop",
      launchPath: "/usr/share/applications/helium.desktop",
    },
  ])("round-trips $name with its host identity", (app) => {
    const text = formatNativeAppMention(app, "desktop");
    const mentions = collectNativeAppMentions(`Use ${text} please`);
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toMatchObject({ app, environmentId: "desktop" });
    expect(parseNativeAppMention(mentions[0]!.href)?.app).toEqual(app);
    const projected = projectComposerContextForProvider({ text, records: [] });
    expect(projected).toBe(
      `${app.name} (desktop app on this computer; use the computer_* tools with app ${JSON.stringify(app.bundleId)})`,
    );
    expect(projected).not.toContain("t3-app://");
  });
  it("names the linked machine an app is on, with the environmentId its tools take", () => {
    const spotify = { name: "Spotify", bundleId: "com.spotify.client" };
    const text = `use ${formatNativeAppMention(spotify, "env-mac")} and ${formatNativeAppMention(spotify, "env-cups")}`;
    const machines = {
      environmentId: EnvironmentId.make("env-cups"),
      linked: new Map([[EnvironmentId.make("env-mac"), "Julius's MacBook Pro"]]),
    };
    expect(projectComposerContextForProvider({ text, records: [], machines })).toBe(
      'use Spotify (desktop app on Julius\'s MacBook Pro; use the computer_* tools with environmentId "env-mac" and app "com.spotify.client") and Spotify (desktop app on this computer; use the computer_* tools with app "com.spotify.client")',
    );
    expect(
      projectComposerContextForProvider({
        text,
        records: [],
        machines: { ...machines, linked: new Map() },
      }),
    ).toContain('another machine, environmentId "env-mac", that this one is not linked to');
  });
  it("preserves paths containing spaces and Markdown punctuation", () => {
    const app = { name: "Example", launchPath: "C:\\Apps\\Example (Dev)\\app.exe" };
    expect(collectNativeAppMentions(formatNativeAppMention(app, "host"))[0]?.app).toEqual(app);
  });
});
