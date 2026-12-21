# FPV DVR Enhancer

Clean up and enhance the DVR footage from your FPV goggles, right in the browser, and export it ready for Instagram Reels, TikTok and YouTube Shorts.

**https://fpv-dvr-enhancer.com** · in Spanish: **https://fpv-dvr-enhancer.com/es**

Also as offline apps, with the same engine: [iPhone and iPad](https://apps.apple.com/app/id6837929910) · [Android](https://play.google.com/store/apps/details?id=com.fpvdvrenhancer.app)

Everything runs on your device: the video is never uploaded. It's a static site (HTML, CSS, ES modules and WebGL2 shaders) with no backend and no build step.

## What it does

**Analog** (HDZero, Walksnail and DJI goggles recording analog, box goggles and monitors with DVR)

| Problem | How it's handled |
| --- | --- |
| Noise / snow | Motion-compensated recursive temporal filter (hierarchical block matching on the GPU) plus an adaptive spatial bilateral |
| Rainbow (cross-color) on edges, textures and the OSD | Its phase flips every frame, so averaging chroma over time cancels it; chroma is also suppressed on fine texture |
| Smeared or bleeding color | Fast guided filter for chroma, guided by luma (puts color back on real edges), plus manual chroma shift |
| OSD ghosting when filtering | Two hypotheses per pixel: moving history (scene) or static history (OSD) |
| Broken frames, interference bands, color flashes | Detected by a whole-clip signal analysis and rebuilt from neighbouring frames |
| Vertical jitter | Removes the bounce between interlaced fields |
| Washed-out blacks, low contrast | Automatic levels from the histogram, smoothed over time (no flicker), plus local clarity |
| Soft image | Lanczos-3 upscaling with anti-ringing, and sharpening *after* scaling (with coring and anti-halo) |

Formats: MP4, MOV, TS and AVI (MJPEG).

**Digital** (DJI O4 / O4 Pro / O3, Walksnail): color styles, ND filter effect (motion blur that keeps the OSD sharp), Mist and Halation glow, fisheye correction, grain reduction, and trimming without re-encoding.

**Both**

- Slow motion and speed ramps (in-between frames created by following the motion), hyperlapse, several sections exported back to back, and "best moments" markers.
- Social formats (16:9, 4:3, 2K, 9:16, 4:5) with framing and a blurred background.
- Pilot camera as picture-in-picture or split screen, synced with the DVR.
- GPS minimap, altitude profile, speedometer and 3D flight, read from the OSD itself (no telemetry files). It works today with Betaflight on DJI goggles (LAT/LON with decimals) and analog (Plus Code), with ArduPilot on DJI goggles (LAT/LON) and with INAV on analog (LAT/LON, beta); ArduPilot on analog, INAV on DJI, Walksnail, HDZero and Betaflight's decimal LAT/LON on analog need test videos first. Without the position in the OSD, from a GPX track (ArduPilot, INAV, GPS loggers), lined up with the video automatically by comparing the turns in the image with the GPS heading. Points of interest from OpenStreetMap and your own marks.
- Text, stickers and your logo. Audio cleanup: hum, clicks, loudness normalization.

## Export

- **WebCodecs**: decodes (H.264/H.265) and encodes H.264 High frame by frame through the same shaders, without dropping frames. Muxing with [mp4-muxer](https://github.com/Vanilagy/mp4-muxer); demuxing with [mp4box.js](https://github.com/gpac/mp4box.js), which only reads the `moov` index (samples are read from the `File` in chunks, so the whole video is never loaded into memory).
- Audio: the original AAC is copied or, if cleaned, re-encoded to AAC 192 kbps with `AudioEncoder`.
- Fallback when the browser can't decode with WebCodecs: real-time recording with `MediaRecorder`.

## Privacy and network requests

The video never leaves your device. The site only makes these requests:

- Google Fonts.
- Elevation tiles for the map relief (Mapzen Terrain Tiles on AWS), only when the video has GPS in the OSD.
- OpenStreetMap (Overpass API), only when you turn on points of interest: it sends the flight's bounding box.
- Anonymous, cookieless analytics (Umami), only on fpv-dvr-enhancer.com. Copies of this code on other domains don't load it.

## Running it locally

```bash
python3 -m http.server 8000
# http://localhost:8000/                    English
# http://localhost:8000/?lang=es            Spanish
# http://localhost:8000/?src=my_video.mp4   opens a video served next to index.html
```

Works best in Chrome or Edge on desktop. Safari works on recent macOS, iOS and iPadOS. The test hooks (`?src=`, `window.__app`, `window.__noDownload`) only exist on `localhost` / `127.0.0.1`.

## Tests

Deno, headless Chrome, ffmpeg and ffprobe.

```bash
deno run -A tests/run.ts    # load, 1 s export, audio/video sync, several sections (synthetic clip)
deno run -A tests/avi.ts    # AVI (MJPEG) reader
deno run -A tests/h264.ts   # export when the H.264 encoder fails (as in Firefox)
deno run -A tests/gpx.ts    # GPX reader (add DVR files with a Plus Code to also test the automatic sync)
```

The other tests (GPS reading, map, 3D flight, points of interest, marks) take a real DVR file as an argument; sample flights aren't included in the repository.

## Code layout

| Files | Contents |
| --- | --- |
| `index.html`, `css/app.css`, `js/portada.js` | Landing page and editor UI |
| `js/app.js` | Entry point |
| `js/shaders.js`, `js/renderer.js` | GPU processing chain (WebGL2) |
| `js/estado.js` | State, settings (Signal + Style), storage and output geometry |
| `js/ui-util.js`, `js/ui.js`, `js/reproduccion.js` | UI panels, preview, timeline |
| `js/salud.js`, `js/analisis.js` | Signal analysis; black bars, noise and OSD mask |
| `js/carga.js`, `js/exportar.js`, `js/salida.js` | Loading (mp4box) and export (WebCodecs + mp4-muxer) |
| `js/avi.js`, `js/ts.js`, `js/h264.js`, `js/mov-png.js` | Containers and codecs: AVI (MJPEG), MPEG-TS, H.264 helpers, MOV with alpha |
| `js/velocidad.js`, `js/momentos.js` | Speed ramps and best moments |
| `js/piloto.js` | Second camera (pilot) |
| `js/audio.js`, `js/audio-dsp.js`, `js/audio-worker.js` | Audio: decoding, cleanup in a Worker, preview |
| `js/mapa*.js` | GPS read from the OSD, minimap, profile, speedometer, 3D flight |
| `js/gpx.js` | GPX tracks and lining them up with the video |
| `js/telemetria.js`, `js/graficos.js` | Drone camera footage with the DVR's GPS, and GPX tracks; overlays exported as separate files |
| `js/poi.js` | Points of interest and marks |
| `js/texto.js`, `js/lut.js` | Text and stickers; `.cube` LUTs |
| `js/i18n.js`, `js/i18n-en.js` | Languages |
| `tests/` | Automated tests (Deno) and analysis tools |

Conventions: identifiers are in English; UI text, comments and file names are in Spanish. UI text is written in Spanish and its English translation goes in `js/i18n-en.js`. Variables prefixed with `b` (`loadB`, `bActive`…) belong to the second camera (track B).

## Bugs and contributions

The most useful bug report includes the **original DVR file** (or a short clip of it, straight from the goggles or SD card), your goggles and your browser. Open an issue or use the form at https://fpv-dvr-enhancer.com/support.

Pull requests are welcome, but this is a one-person project and reviews may take a while.

## License

Copyright (C) 2026 Pablo Ledesma

The code is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License, version 3, as published by the Free Software Foundation. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY. See [`LICENSE`](LICENSE).

**Not covered by the GPL:**

- **Name and logo.** "FPV DVR Enhancer" and its logo (`favicon.svg`, `favicon.ico`, `img/icon-*.png`, `img/apple-touch-icon.png`, `img/og.jpg`).
- **Videos and images in `img/`.** They belong to their owners, including FPV footage by @altivisstudio and BetaFPV's logo and product photos (`img/stickers/`). Don't reuse them without permission.

Bundled libraries keep their own licenses: see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
