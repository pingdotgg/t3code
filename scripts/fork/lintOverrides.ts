// Fork-only Tandem UI files are English-only and exempt from i18n copy checks.
export const forkUntranslatedCopyOverride = {
  files: [
    "apps/web/src/tandem/**",
    "apps/web/src/components/ports/**",
    "apps/web/src/components/pet/**",
    "apps/web/src/components/ProjectBoardPanel.tsx",
    "apps/web/src/components/ProjectBoardPanel.logic.ts",
    "apps/web/src/projectBoardPalette.tsx",
    "apps/web/src/components/chat/workModes.ts",
    "apps/web/src/components/chat/WorkModeControl.tsx",
    "apps/web/src/components/chat/JcodeModelVariantControls.tsx",
    "apps/web/src/components/chat/JcodeHarnessToggle.tsx",
    "apps/web/src/components/settings/PetEnabledRow.tsx",
    "apps/web/src/components/settings/JcodeAsciiAnimationRow.tsx",
    "apps/web/src/threadRollover.tsx",
    "apps/web/src/workspaceScopeWarningUi.tsx",
    "apps/web/src/composerAttachmentsPalette.tsx",
    "apps/web/src/components/SidebarProjectHeader.tsx",
  ],
  rules: { "t3code/no-untranslated-copy": "off" as const },
};
