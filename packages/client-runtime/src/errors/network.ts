import { msg } from "gt-i18n";

export const NETWORK_BLOCKING_HINT = msg(
  "Your DNS or firewall may be blocking T3 Connect. Try another network, such as a different Wi-Fi or mobile data.",
);

/** For a relay request that timed out: a slow relay and a blocked network look the same from here. */
export const RELAY_TIMEOUT_HINT = msg(
  "T3 Connect may be slow right now, or your network may be blocking it. Try again in a few minutes, or try another network.",
);

/** For a host that stopped answering on an open connection, so the network path was already working. */
export const UNRESPONSIVE_HOST_HINT = msg("It may be overloaded, asleep, or off the network.");
