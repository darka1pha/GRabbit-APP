cask "grabbit" do
  arch arm: "arm64", intel: "x64"

  version "1.5.1"
  sha256 arm:   "53179d32c80b091b994f867be716bda31015c50bd43234cded30a6aa025fded4",
         intel: "4142ecd14964926c74d39144f3d9505d4135cb81714dfd9fbfe3b22dce6f4d89"

  url "https://github.com/darka1pha/GRabbit-APP/releases/download/v#{version}/GRabbit-#{version}-#{arch}.dmg",
      verified: "github.com/darka1pha/GRabbit-APP/"
  name "GRabbit"
  desc "Fast, minimal download manager and media grabber"
  homepage "https://grabbit.darkalpha.ir"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true
  depends_on macos: ">= :monterey"

  app "GRabbit.app"

  zap trash: [
    "~/Library/Application Support/GRabbit",
    "~/Library/Caches/com.grabbit.desktop",
    "~/Library/Preferences/com.grabbit.desktop.plist",
    "~/Library/Saved Application State/com.grabbit.desktop.savedState",
  ]
end
