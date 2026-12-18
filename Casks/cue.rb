cask "cue" do
  arch arm: "arm64"
  version "0.2.8"
  sha256 "7c0c82a7d02c796593c6c8fdd45975d9fe22685e61cd73bd7aa17d58c39c1f17"

  url "https://github.com/ImLukeF/cue/releases/download/core-v#{version}/Cue-#{version}-#{arch}.dmg",
      verified: "github.com/ImLukeF/cue/"
  name "Cue"
  desc "Mission control for coding agents, background bots, tasks, and local deploys"
  homepage "https://cue.heyparley.app/"

  livecheck do
    url :url
    regex(/^core-v?(\d+(?:\.\d+)+)$/i)
    strategy :github_latest
  end

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: ">= :sonoma"

  app "Cue.app"

  zap trash: [
    "~/.cue",
    "~/Library/Application Support/Cue",
    "~/Library/Caches/com.imluke.cue",
    "~/Library/Logs/Cue",
    "~/Library/Preferences/com.imluke.cue.plist",
    "~/Library/Saved Application State/com.imluke.cue.savedState",
  ]
end
