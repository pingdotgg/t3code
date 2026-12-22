const { getAvailableBackends } = await loadSpeechModule(moduleUrl);
process.send(
  getAvailableBackends()
    .filter((device) => device.deviceType === "gpu" || device.deviceType === "igpu")
    .map((device) => ({
      id: JSON.stringify([device.kind, device.deviceId ?? device.name]),
      name: device.description || device.name,
    })),
);
