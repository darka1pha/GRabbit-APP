#!/usr/bin/env node
/**
 * Generate Windows Package Manager (winget) and Homebrew Cask manifests
 * from a release version and SHA256SUMS.txt file.
 *
 * Usage:
 *   node scripts/generate-manifests.mjs --version 1.5.1 --checksums path/to/SHA256SUMS.txt [--out packaging]
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO = 'darka1pha/GRabbit-APP';
const HOMEPAGE = 'https://grabbit.darkalpha.ir';

function parseArgs(argv) {
  const args = { version: '', checksums: '', out: 'packaging' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--version' && next) {
      args.version = next.replace(/^v/i, '').trim();
      i++;
    } else if (flag === '--checksums' && next) {
      args.checksums = next;
      i++;
    } else if (flag === '--out' && next) {
      args.out = next;
      i++;
    }
  }
  if (!args.version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(args.version)) {
    throw new Error(`Invalid or missing --version: "${args.version}"`);
  }
  if (!args.checksums) {
    throw new Error('Missing required --checksums <path> argument');
  }
  return args;
}

function parseChecksums(filePath) {
  const text = readFileSync(filePath, 'utf8');
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match) {
      map.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  return map;
}

function requireHash(map, filename) {
  const hash = map.get(filename);
  if (!hash) {
    throw new Error(`Missing SHA-256 entry for "${filename}" in checksums file`);
  }
  return hash;
}

function renderWingetVersion(version) {
  return `# yaml-language-server: $schema=https://aka.ms/winget-manifest.version.1.9.0.schema.json
PackageIdentifier: DarkAlpha.GRabbit
PackageVersion: ${version}
DefaultLocale: en-US
ManifestType: version
ManifestVersion: 1.9.0
`;
}

function renderWingetInstaller(version, winSha256) {
  const url = `https://github.com/${REPO}/releases/download/v${version}/GRabbit-Setup-${version}.exe`;
  return `# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.9.0.schema.json
PackageIdentifier: DarkAlpha.GRabbit
PackageVersion: ${version}
Platform:
  - Windows.Desktop
MinimumOSVersion: 10.0.17763.0
InstallerType: nullsoft
Scope: user
InstallModes:
  - interactive
  - silent
UpgradeBehavior: install
FileExtensions:
  - torrent
Installers:
  - Architecture: x64
    InstallerUrl: ${url}
    InstallerSha256: ${winSha256.toUpperCase()}
ManifestType: installer
ManifestVersion: 1.9.0
`;
}

function renderWingetLocale(version) {
  return `# yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.1.9.0.schema.json
PackageIdentifier: DarkAlpha.GRabbit
PackageVersion: ${version}
PackageLocale: en-US
Publisher: DarkAlpha
PublisherUrl: https://github.com/darka1pha
PublisherSupportUrl: https://github.com/${REPO}/issues
Author: DarkAlpha
PackageName: GRabbit
PackageUrl: ${HOMEPAGE}
License: MIT
LicenseUrl: https://github.com/${REPO}/blob/main/LICENSE
ShortDescription: Fast, minimal download manager and media grabber for 1,000+ sites, BitTorrent, and Shazam song recognition.
Description: >-
  GRabbit is an open-source, cross-platform download manager and media grabber powered by aria2,
  yt-dlp, and FFmpeg. Download multi-connection files, torrents, YouTube/Spotify/Instagram media,
  and identify songs in a clean, minimal interface.
Moniker: grabbit
Tags:
  - download-manager
  - downloader
  - media
  - yt-dlp
  - aria2
  - torrent
  - video
  - audio
ReleaseNotesUrl: https://github.com/${REPO}/releases/tag/v${version}
ManifestType: defaultLocale
ManifestVersion: 1.9.0
`;
}

function renderHomebrewCask(version, armSha256, x64Sha256) {
  return `cask "grabbit" do
  arch arm: "arm64", intel: "x64"

  version "${version}"
  sha256 arm:   "${armSha256}",
         intel: "${x64Sha256}"

  url "https://github.com/${REPO}/releases/download/v#{version}/GRabbit-#{version}-#{arch}.dmg",
      verified: "github.com/${REPO}/"
  name "GRabbit"
  desc "Fast, minimal download manager and media grabber"
  homepage "${HOMEPAGE}"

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
`;
}

function main() {
  const { version, checksums, out } = parseArgs(process.argv.slice(2));
  const hashes = parseChecksums(resolve(checksums));

  const winSha256 = requireHash(hashes, `GRabbit-Setup-${version}.exe`);
  const armSha256 = requireHash(hashes, `GRabbit-${version}-arm64.dmg`);
  const x64Sha256 = requireHash(hashes, `GRabbit-${version}-x64.dmg`);

  const outRoot = resolve(out);
  const wingetDir = join(outRoot, 'winget', 'manifests', 'd', 'DarkAlpha', 'GRabbit', version);
  const brewDir = join(outRoot, 'homebrew', 'Casks');

  mkdirSync(wingetDir, { recursive: true });
  mkdirSync(brewDir, { recursive: true });

  writeFileSync(join(wingetDir, 'DarkAlpha.GRabbit.yaml'), renderWingetVersion(version), 'utf8');
  writeFileSync(join(wingetDir, 'DarkAlpha.GRabbit.installer.yaml'), renderWingetInstaller(version, winSha256), 'utf8');
  writeFileSync(join(wingetDir, 'DarkAlpha.GRabbit.locale.en-US.yaml'), renderWingetLocale(version), 'utf8');
  writeFileSync(join(brewDir, 'grabbit.rb'), renderHomebrewCask(version, armSha256, x64Sha256), 'utf8');

  console.log(`Generated winget & Homebrew Cask manifests for v${version} in ${outRoot}`);
}

main();
