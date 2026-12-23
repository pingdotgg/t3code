// Pauses the app shown in Now Playing, then resumes it once file descriptor 3 closes. The desktop
// process holds that pipe while the microphone is open, so media also resumes if T3 Code crashes.
// MediaRemote is private and macOS 15.4+ hides its state from other apps, but osascript can read it.
ObjC.import("Foundation");
// oxlint-disable-next-line no-unused-vars -- osascript calls run as the script entry point.
function run() {
  const PLAY = 0;
  const PAUSE = 1;
  void $.NSBundle.bundleWithPath("/System/Library/PrivateFrameworks/MediaRemote.framework").load;
  const MRNowPlayingRequest = $.NSClassFromString("MRNowPlayingRequest");
  const nowPlaying = () => {
    const path = MRNowPlayingRequest.localNowPlayingPlayerPath;
    const item = MRNowPlayingRequest.localNowPlayingItem;
    if (path.isNil() || item.isNil() || item.nowPlayingInfo.isNil()) return null;
    const app = path.valueForKey("client");
    if (app.isNil()) return null;
    const rate = item.nowPlayingInfo.objectForKey("kMRMediaRemoteNowPlayingInfoPlaybackRate");
    return { path, pid: app.processIdentifier, playing: Number(rate.js) > 0 };
  };
  // Addressed to one player: a plain MRMediaRemoteSendCommand goes to whichever app is in front
  // by the time it arrives. The state follows a moment later.
  const send = (player, command) => {
    MRNowPlayingRequest.alloc
      .initWithPlayerPath(player.path)
      .sendCommandOptionsQueueCompletion(command, $(), $(), $());
    for (let attempt = 0; attempt < 40; attempt++) {
      delay(0.025);
      const current = nowPlaying();
      if (current && current.pid === player.pid && current.playing === (command === PLAY))
        return true;
    }
    return false;
  };

  const player = nowPlaying();
  if (!player || !player.playing) return "idle";
  const paused = send(player, PAUSE);
  void $.NSFileHandle.alloc.initWithFileDescriptor(3).readDataToEndOfFile;
  if (!paused) return "not paused";
  // Anything the user started meanwhile, or another app now in front, is left alone.
  const current = nowPlaying();
  if (!current || current.playing || current.pid !== player.pid) return "changed";
  return send(player, PLAY) ? "resumed" : "not resumed";
}
