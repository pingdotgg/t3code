// Both the packager and early Electron startup read these values. Keep this module free of runtime imports.
export const keplerIdentity = {
  appId: "com.kaventures.kepler",
  linuxEntry: "kepler-research.desktop",
  profile: "Kepler Research",
  branding: { baseName: "Kepler", stageLabel: "Beta", displayName: "Kepler (Beta)" },
  icons: {
    linuxIconPng: "kepler/icon.png",
    macIconPng: "kepler/icon.png",
    windowsIconIco: "kepler/icon.ico",
  },
  artifactName: "Kepler-${version}-${os}-${arch}.${ext}",
  manifest: {
    name: "kepler-research",
    main: "electron.cjs",
    homepage: "https://github.com/KAVentures/Kepler",
    author: "KAVentures",
    description: "A local workspace for research, manuscripts and independent AI review.",
  },
  // Unsigned x64 previews currently need 371 loose files. Native probes still apply.
  windowsFileLimit: 390,
} as const;
