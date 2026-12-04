# AIO Converter

An offline Windows 11 x64 file converter with optional online media, gallery, and file downloads. The application source is MIT licensed. Bundled engines retain their own licenses.

## Install

Download the Windows x64 `AIO-Converter-Setup-<version>.exe` from
[GitHub Releases](https://github.com/DvineConqueror/AIO-Converter/releases/latest),
then run it. The full installer contains Electron, ImageMagick, FFmpeg, LibreOffice,
Poppler, Pandoc, 7-Zip, yt-dlp, Deno, gallery-dl, and aria2. Installation and local conversion do not
download anything. No Microsoft Office installation or account is required.

The current build is an **unsigned release candidate**. Windows may show a
reputation warning. Check RELEASE-CHECKLIST.md and VERIFICATION.md for outstanding
clean-machine testing and third-party redistribution checks; publication does not
mean those checks are complete.

Installation is per user and creates a Start menu entry. To omit the desktop shortcut, launch the installer with `--no-desktop-shortcut` (for example, `& .\AIO-Converter-Setup-0.2.0.exe --no-desktop-shortcut` in PowerShell).

## Use

1. Add or drop files. Ctrl+O opens the file picker.
2. Choose each target format, or apply a format to compatible idle files.
3. Adjust settings in the file drawer. Use **Save as preset** to reuse them through **Presets** in the conversion queue.
4. Choose an output folder and convert. Review any format-loss warnings first.
5. Review the batch totals and open the output folder. Use **View error** on a failed file for recovery steps, then retry it or choose **Retry failed**.

Conversions and downloads keep the folder selected when queued. A retry uses the current folder. Original files are preserved. Existing outputs receive numbered suffixes. PDF page images are grouped into a result folder. The app checks the output folder before starting work. Jobs and batch summaries last for the session. Appearance, output folder, saved presets and the notification preference are stored locally. Enable batch notifications in **Settings** to get a Windows notification when a conversion batch finishes while minimized.

See [SUPPORTED-FORMATS.md](SUPPORTED-FORMATS.md) for directional conversion coverage and limits.

## Download links

Open **Download links** and paste one public URL per line or import a `.txt` list. Choose an output type and press **Queue download**. The destination is in the bottom bar. Each queue item can be cancelled, retried, removed, or revealed after it is saved.

- **Video and audio** use yt-dlp. Choose up to 2160p or best available, export to MP4, MKV, WebM, MOV, MP3, M4A, WAV, FLAC, Opus, or OGG, and optionally include up to 50 items per playlist. Live-from-start capture and chapter splitting depend on the source.
- **Image gallery** uses gallery-dl to save up to 250 original files from a supported public gallery. **Direct file** saves the original bytes from a public HTTP(S) URL.
- **BitTorrent** accepts v1 magnet links and local `.torrent` files, including v1-compatible hybrid torrents. The app caps each torrent at 1,000 files and 20 GiB. Peers may exchange pieces while a job runs. Seeding stops at completion.
- **Download options** include subtitle language, SRT, VTT, or ASS sidecars, embedded subtitles and thumbnails where the output format supports them, metadata, SponsorBlock, filename presets, site folders, a media speed limit, and up to four simultaneous jobs. **Save as defaults** stores these selections on the device.
- AIO Converter uses numbered suffixes to preserve existing outputs. This workspace needs an internet connection and is intended for public, non-DRM sources that you have permission to save. Website support depends on the bundled extractors.

Public URLs cannot include embedded credentials or custom ports. The direct-file downloader checks each redirect and pins the public DNS result for the connection. The media and gallery downloaders check the initial address and manage their own subsequent requests. Queues and URLs remain session-local.

## Develop and rebuild

Requires Node.js 22+, npm, Windows 11 x64 and internet access **on the build machine** to acquire dependencies and engines.

```powershell
npm ci
npm run engines
npm test
npm run test:engines
npm run test:downloads
npm run test:matrix
npm run build
npm run dev
npm run pack
npm run dist
```

`npm run engines` downloads version-pinned engine archives, verifies known checksums, records initial acquisition hashes for remaining packages, and unpacks into ignored `vendor/`. Downloads are resumable. LibreOffice uses an MSI administrative extraction; it is not installed globally. Engine packages include large executables, dictionaries, fonts and runtime DLLs. Allow several GiB for cache, vendor, unpacked build and installer.

For a graphical preview, `npm run preview` starts Vite. Browser preview cannot convert or download files. Real operations require the Electron preload bridge.

`node scripts/verify-desktop.mjs` tests the built app with Playwright's Electron launcher. Set `AIO_PACKAGED_EXE` to an unpacked executable path to test packaged resources. Artifacts live under `output/`.

`node scripts/verify-downloads.mjs [path-to-packaged-exe]` checks native link downloads and captures the download workspace. `npm run test:downloads -- <public-media-url>` checks MP4, MP3, cancel and retry against a real link. Both use the network.

## Architecture

- `src/shared`: conversion routes and typed bridge contract.
- `src/core`: file validation, serial queue, process lifecycle, engine adapters, output publication.
- `src/main`: isolated desktop bridge, native dialogs and preferences.
- `src/renderer`: plain TypeScript DOM UI and accessible desktop styles.
- `scripts`: acquisition, build, fixtures, conversion matrix, desktop verification and checksums.

Engine arguments are built in the main process with shell execution disabled. Renderer has no Node integration, cannot navigate to external pages, and cannot issue external network requests. Office profiles disable macros/link updates. ImageMagick policies disable external delegates and dangerous coders. Archives are listed and checked before extraction and inspected again afterward.

External engine processes remain native programs running as the current user; this is not an OS-level malware sandbox. Keep dependencies patched and do not treat conversion as antivirus scanning.

## Release

GitHub Actions setup, first push and version-tag commands are in
[docs/GITHUB-SETUP.md](docs/GITHUB-SETUP.md). Pushes/PRs run source checks;
version tags build the full Windows installer, verify checksums, and publish a
GitHub Release with the installer attached.

`npm run dist` creates the full NSIS installer and a SHA-256 sidecar. Do not publish until all RELEASE-CHECKLIST.md gates are satisfied, including corresponding engine/dependency source materials and an offline clean-machine test. No auto-updater or telemetry is included. Website requests occur for downloads explicitly queued by the user.
