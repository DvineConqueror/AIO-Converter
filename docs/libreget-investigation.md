# LibreGet download investigation

## Installed executable

- Artifact: `%LOCALAPPDATA%/LibreGet/libreget.exe`, version resource 1.0.0, Windows x86-64 PE, 110,090,752 bytes.
- SHA-256: `143a670395be7b47b767df5cdd3db745e6eb0a1aa67dd5eb1c1f5c976c9518b4`.
- Ghidra 12.1.4 imported the PE headlessly with image base `0x140000000`. Targeted disassembly used RIP-relative addresses and the PE unwind table. Ghidra emitted partial pseudocode at the gallery executable-name reference. The whole-program REA provider hit its 330-second startup limit and returned no retained analysis Evidence ID. The targeted capture SHA-256 is `124b65d94468508b2c40dc6873969b760e34faf7a753d01d02d3fa7e104e858b`.

| Instruction RVA | Referenced data RVA | Referenced bytes |
| --- | --- | --- |
| `0x006e59f1` | `0x0437dd2f` | `--split-chapters` |
| `0x006e7801` | `0x0437d99e` | `--merge-output-format` |
| `0x006e7eb2` | `0x0437da04` | `--ffmpeg-location` |
| `0x0163b5ae` | `0x043ecd54` | `gallery-dl.exe` |

The first three fragments load separate flag strings and call the same pair of routines. This is consistent with building a yt-dlp argument list. The gallery fragment loads the 14-byte executable name into a separate call. These are static observations from the installed build. Remote availability and actual runtime command arguments were not observed.

## Public source

Source was inspected at commit `a8aacc771a0ea28a92687b978efc6b3b8552b849`, under GPLv3. Its version is consistent with the PE version resource. Exact source-to-binary equivalence remains unverified.

- Routing prioritizes gallery and bulk handlers, checks native platform extractors, and uses generic yt-dlp as a fallback. A separate URL resolver checks for directly downloadable files. [Registry setup](https://github.com/OpenSelena/libreget/blob/a8aacc771a0ea28a92687b978efc6b3b8552b849/src-tauri/src/lib.rs#L225-L259) · [URL resolver](https://github.com/OpenSelena/libreget/blob/a8aacc771a0ea28a92687b978efc6b3b8552b849/src-tauri/src/core/url_resolver.rs#L19-L38)
- Rules use the first enabled match. Channel polling records the current entries on its first run, then queues or notifies on new items according to the configured follow. [Rules](https://github.com/OpenSelena/libreget/blob/a8aacc771a0ea28a92687b978efc6b3b8552b849/src-tauri/src/core/rules.rs#L74-L96) · [Channel polling](https://github.com/OpenSelena/libreget/blob/a8aacc771a0ea28a92687b978efc6b3b8552b849/src-tauri/src/core/channel_poller.rs#L39-L147)
- Torrents use librqbit. Word-code file transfer uses a separately configured TCP relay. Telegram and signed-in Bilibili are dedicated integrations, and transcription invokes a local Whisper CLI and GGML model. [Torrents](https://github.com/OpenSelena/libreget/blob/a8aacc771a0ea28a92687b978efc6b3b8552b849/src-tauri/src/platforms/magnet/mod.rs) · [Relay](https://github.com/OpenSelena/libreget/blob/a8aacc771a0ea28a92687b978efc6b3b8552b849/src-tauri/libreget-core/src/platforms/p2p.rs#L18-L32) · [Telegram](https://github.com/OpenSelena/libreget/blob/a8aacc771a0ea28a92687b978efc6b3b8552b849/src-tauri/plugins/telegram/src/lib.rs) · [Bilibili](https://github.com/OpenSelena/libreget/tree/a8aacc771a0ea28a92687b978efc6b3b8552b849/src-tauri/libreget-core/src/platforms/bilibili) · [Whisper](https://github.com/OpenSelena/libreget/blob/a8aacc771a0ea28a92687b978efc6b3b8552b849/src-tauri/libreget-core/src/core/tools/whisper.rs)
- The course catalog contains 36 provider IDs in this commit. Searches of the course frontend and Rust plugin found no Coursera, Domestika, or Skillshare connectors, although the README names them. The README describes skipping DRM-protected lectures. [Course catalog](https://github.com/OpenSelena/libreget/blob/a8aacc771a0ea28a92687b978efc6b3b8552b849/src-tauri/plugins/courses/src/catalog.rs#L109-L799) · [README](https://github.com/OpenSelena/libreget/blob/a8aacc771a0ea28a92687b978efc6b3b8552b849/README.md#L580)

AIO Converter uses its own Electron queue, renderer, direct-file HTTP client, and staging rules. yt-dlp, gallery-dl, and aria2 are separately shipped processes with their own notices. The application does not incorporate LibreGet source code.
