# Compressinator

Compressinator is a Windows x64 desktop app for compressing, converting, and trimming videos. Build it from source and install FFmpeg separately to process files locally.

![Compressinator with the video drop area and output settings open](docs/Compressinator.png)

## Features

- Queue multiple videos, reorder them, and process them one at a time with shared output settings.
- Trim each video with a thumbnail timeline and preview the selected clip before encoding.
- Export MP4, MKV, MOV, WebM, or an animated GIF.
- Choose a target file size or quality factor (CRF). Video exports also support frame-rate selection.
- See estimated and actual output sizes, track progress per video, and retry failed or cancelled jobs.

## Using the app

1. Click **Choose Videos** or drop one or more videos into the app.
2. Edit the output filename on the video card. To trim the video, click **Trim** on its thumbnail and drag the timeline handles.
3. Choose a format and encoding options in **Output Settings**.
4. Click **Compress Video** or **Convert to GIF**. For a batch, the button shows the number of videos to process.

### Output files

The app saves each output beside its source and preserves the original. If the output filename already exists, the first attempt reports a conflict. Retrying saves to an available numbered filename, such as `clip (2).mp4`.

Target file sizes are approximate. Animated GIFs loop at 12 fps, are up to 480 px wide, and have no audio.

## Development

### Prerequisites

- Windows x64
- Node.js 20.19 or later in the 20.x series, or Node.js 22.12 or later
- Rust installed via rustup and the required Windows build tools. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/#windows)
- A Windows x64 FFmpeg build containing both `ffmpeg.exe` and `ffprobe.exe`. Choose a build with `libx264`, `libx265`, `libvpx-vp9`, `libopus`, and `aac` for all export options. [FFmpeg downloads](https://ffmpeg.org/download.html)

Add the FFmpeg `bin` directory to your Windows user `PATH`. Open a new PowerShell window and confirm both commands work:

```powershell
ffmpeg -version
ffprobe -version
```

Restart Compressinator after changing `PATH`. If you launch it through an editor, restart the editor as well.

### Run locally

From the project folder, install dependencies and launch the desktop app in development mode.

```powershell
npm ci
npm run tauri dev
```

Run `npm run build` to type-check and build the frontend.

## Third-party software

The app uses Tauri, TypeScript, and Vite. It runs the separately installed FFmpeg and FFprobe executables from `PATH` for encoding and media inspection. [FFmpeg licensing guidance](https://ffmpeg.org/legal.html)

## Source releases

GitHub releases provide the Compressinator source code and app assets. Download the **Source code (zip)** archive for the version you want and extract it on Windows x64.

Install the [prerequisites](#prerequisites), including FFmpeg and FFprobe on your Windows `PATH`, then follow [Run locally](#run-locally) to launch the app from the extracted folder.

To build a standalone Windows executable, run the following from the extracted folder after `npm ci`.

```powershell
.\node_modules\.bin\tauri.cmd build --no-bundle
```

The executable is written to `src-tauri\target\release\Compressinator.exe` and uses the FFmpeg and FFprobe installed on your system.
