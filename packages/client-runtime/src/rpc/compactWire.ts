// The Labs "Compact sync" switch. Each wire opt-in it covers reads this when a socket opens or a
// subscription starts, so a change applies from the next connection.
let enabled = false;

export const setCompactWireEnabled = (value: boolean): void => {
  enabled = value;
};

export const compactWireEnabled = (): boolean => enabled;
