# GRabbit Package Manager Manifests

This directory holds generated distribution manifests for **Windows Package Manager (`winget`)** and **Homebrew Cask (macOS)**.

## Regenerating for a New Release

After a GitHub Release is published (or locally with `SHA256SUMS.txt`):

```bash
node scripts/generate-manifests.mjs \
  --version 1.5.1 \
  --checksums path/to/SHA256SUMS.txt \
  --out packaging
```

The Release workflow (`.github/workflows/release.yml`) also runs this automatically on every `v*` tag and attaches `GRabbit-<version>-packaging-manifests.tar.gz` to the GitHub Release.

## Windows (`winget`)

1. Validate locally on Windows:
   ```powershell
   winget validate --manifest packaging/winget/manifests/d/DarkAlpha/GRabbit/1.5.1
   ```
2. Submit to [`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs) by copying `packaging/winget/manifests/d/DarkAlpha/GRabbit/<version>/` into your fork and opening a PR (or using `wingetcreate`).
3. Once merged, users can install and upgrade via:
   ```powershell
   winget install DarkAlpha.GRabbit
   ```

## macOS (Homebrew Cask)

1. Copy `packaging/homebrew/Casks/grabbit.rb` into a tap repo (e.g. `darka1pha/homebrew-tap` under `Casks/grabbit.rb`).
2. Users can then install and upgrade via:
   ```bash
   brew tap darka1pha/tap
   brew install --cask grabbit
   ```
   Or test directly from a local checkout:
   ```bash
   brew install --cask packaging/homebrew/Casks/grabbit.rb
   ```
