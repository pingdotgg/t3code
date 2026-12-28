export const DEFAULT_SERVER_PORT = 3773;

/**
 * Where a server goes when the default port is taken. Clients look for a moved server on these
 * same ports, so changing them strands saved addresses. Windows reserves ports in blocks of about
 * 100, so they are far apart, and they stay below the default ephemeral ranges.
 */
export const BACKUP_SERVER_PORTS = [23_773, 28_773] as const;

export const SERVER_PORTS = [DEFAULT_SERVER_PORT, ...BACKUP_SERVER_PORTS] as const;
