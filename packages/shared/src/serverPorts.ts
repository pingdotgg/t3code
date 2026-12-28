export const DEFAULT_SERVER_PORT = 3773;

/**
 * Where a server goes when it cannot have the default port. A client that saved one of these
 * ports looks for its server on the others, so changing them strands saved addresses. Desktop
 * already counted up to 3774. Windows reserves ports in blocks of about 100, so the other two are
 * far from the default and from each other, and below the default ephemeral ranges.
 */
export const BACKUP_SERVER_PORTS = [3774, 23_773, 28_773] as const;

export const SERVER_PORTS = [DEFAULT_SERVER_PORT, ...BACKUP_SERVER_PORTS] as const;
