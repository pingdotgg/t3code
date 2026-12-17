export interface DriveLinkControls {
  driveLinkUrl?(href: string): string | null;
  openDriveLink?(href: string): Promise<boolean>;
}

export const driveLinkControls: DriveLinkControls | null = null;
