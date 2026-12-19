# Archive Player

A high-end music player for Android, built for a large, carefully tagged personal archive. Companion to [TagForge](https://github.com/manicdolphin/Tagforge).

## Features
- **Library**: albums (grid; sort by artist, title, year or recently added), album artists, songs, folders, playlists, smart lists and search. Scans once, caches tags, re-reads only changed files.
- **Formats**: MP3 (full ID3 reading incl. ReplayGain, archive status and lyrics), FLAC, M4A/AAC, OGG/Opus, WAV.
- **Now playing**: large artwork with a matching glow, format/bitrate/ReplayGain/status chips, a real waveform you can tap or drag to seek, shuffle/repeat (queue or track), favourites, up next, lyrics.
- **Background playback** with notification, lock screen, Bluetooth and headset controls; pauses when headphones are unplugged.
- **Gapless playback** (always on).
- **ReplayGain**: off / track / album / smart (album gain for whole albums, track gain for mixed queues) plus pre-amp.
- **10-band equaliser** (31 Hz – 16 kHz) with presets, your own saved presets, automatic headroom and a soft limiter.
- **Sleep timer**: 15–90 minutes with a gentle fade, or stop at the end of the track or album.
- **A–B repeat** for practising or checking a section.
- **Queue**: play next, add to queue, reorder to next, remove, save as playlist.
- **Playlists**: Favourites, your own playlists, M3U/M3U8 files found in your music folder, and export to `Playlists/*.m3u8`.
- **Smart lists**: recently added/played, most/never played, Needs check, Bootlegs & fan edits, Verified, Remixes & mixes, No artwork — driven by TagForge's archive flags.
- **Synced lyrics** from a `.lrc` file next to the track (or the lyrics tag).
- **Layouts**: cover screen (tabs + mini player), unfolded screen (side menu, library and a now-playing panel).
- "Edit tags in TagForge" opens TagForge.

## Install
Each push to `main` builds an APK on GitHub Actions and publishes it on the **Releases** page. Download `ArchivePlayer-N.apk` on the phone, install, grant "All files access", then choose your music folder.

The APK is signed with `app/archiveplayer.keystore`, so new builds install as updates and keep your library cache, playlists and play counts.

## Under the hood
- `app/src/main/java/.../Engine.kt` — the single ExoPlayer (Media3): queue, ReplayGain volume, sleep timer, A–B loop, play history.
- `EqProcessor.kt` — the 10-band equaliser as an audio processor in the playback chain.
- `PlaybackService.kt` — media session service (notification, lock screen, Bluetooth).
- `app/src/main/assets/www/` — the interface (shares its tag engine with TagForge).
- `tools/dev-server.js` — run the interface on a PC against a music folder: `node tools/dev-server.js /path/to/music`.
- `legacy-web/` — the earlier browser version of Archive Player, its editor and tagger, kept for reference.
