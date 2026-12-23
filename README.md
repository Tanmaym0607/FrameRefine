# FrameRefine AI Upscaler

[Build the project](#build), then run `dist/FrameRefine-Setup.exe` on 64-bit Windows. The installer creates a per-user Start menu shortcut and registers the native messaging host for Brave, Chrome, Edge and Chromium. Follow [the setup guide](Setup.html) to load the same unpacked extension into each compatible browser profile. The settings window closes to the tray.

For unattended installation with a quiet tray launch at sign-in, run `FrameRefine-Setup.exe --install --startup`. This installs the files and shortcuts for the current Windows user. Start the installed app with `--tray` for the current session. Browser extension loading remains a separate step. Other desktop Chromium distributions need Manifest V3, native messaging, hardware WebGPU and a compatible video surface. For a browser with a separate documented Windows native host registry root, run the installed `Register-ChromiumBrowser.ps1 -BrowserRoot 'Vendor\Product'` with that browser's actual root under HKCU\Software.

## Browser video without the extension

FrameRefine finds playing videos in the foreground Chrome, Edge, Brave, Opera, Vivaldi or Firefox window by itself, in normal and fullscreen windows. It watches which part of the window keeps changing, snaps to the edges of the picture and draws the enhanced picture over it. Frames stay in memory. Turn off **Enhance players and browsers without the extension** to stop this.

FrameRefine keeps playback smooth on its own here. When the graphics card cannot keep up, it drops extra passes first and then uses a lighter preset. The badge shows the preset in use.

Press **Shift+Alt+S** in any browser window to scale the video in it at once, and again to stop. A short message confirms it.

The browser has already enlarged the video when FrameRefine captures it. FrameRefine works out the original size, such as 640 × 360, computes the original frame back and gives that to the model. Buttons and subtitles stay as they are. The status line shows the size it found. The extension receives the original frames directly, which also works when a driver enlarges the video in its own way. When the extension reports a video, capture steps aside. Protected video appears black to screen capture and stays untouched. Detection needs movement, so a still scene can take a moment to start. The picture stays while the FrameRefine window is open, so setting changes are visible right away. If nothing appears, `browser-status.json` in `%LOCALAPPDATA%\FrameRefine` says whether a video was found and which program covers it.

## Background videos

FrameRefine works on the video you are using. About a second after another window comes to the front, such as a game, or after the browser is minimized, enhancement stops and its GPU memory is released. The video keeps playing as it is. Enhancement returns when you switch back to it. The FrameRefine window does not count as another window, so settings can be changed while watching.

## Settings and updates

The **Settings** tab holds power, FPS display, startup, video sources and updates.

With **Update automatically** on, FrameRefine asks GitHub every 30 minutes whether a newer release exists, downloads the installer in the background and checks it against the SHA-256 digest that GitHub lists. It installs after a minute without a playing video, a fullscreen app or an open FrameRefine window, then starts again in the tray. Browsers load the new extension files on their own. Previews count as releases. **Check now** works with automatic updates off as well. FrameRefine contacts only GitHub, and only for this.

An update replaces the program's own files. Other files and folders in the install folder stay. The replaced files are kept in `%LOCALAPPDATA%\FrameRefine\updates\previous`, and `update.log` next to it records each update. If anything fails, the old files go back. The installer is not signed, so an update is as trustworthy as the GitHub account that publishes it.

## Architecture: Transformer Lite or CNN

**Playback** has an **Architecture** menu and a **Mode** menu. **Transformer Lite** is a small model for live video up to 1440p. **Always on** keeps it whatever it costs. **Adaptive** uses the CNN while Lite takes longer per frame than the video and frame generation leave. **CNN** offers Adaptive, Efficient, Balanced, Quality and Aggressive, and never uses Lite.

**Image & video** works on files. It offers the full **Transformer**, which has no modes, and the CNN with its four modes. Videos are converted to MP4 at 2×–4× with the original sound. The place is chosen before anything is written, an unfinished file is deleted, and a conversion can be paused. HDR videos are not supported yet.

The app contains the weights of Transformer Lite and of the CNN. The weights of the full Transformer are not included. They are trained on the user's own PC and read from `%LOCALAPPDATA%\FrameRefine\transformer`. The full Transformer is used for files only. The design is in `docs/transformer.md`.

## Playback controls

Press **Scale** in the desktop window or the extension popup, then switch to your video or game. After five seconds FrameRefine scales the window in front. Press **Unscale** to stop, or the button again during the countdown to cancel. **Ctrl+Alt+F8** does the same at once. Unscale and **Shift+Alt+S** share one pause state. Browser videos and supported players are still picked up automatically while FrameRefine is not paused. Other windows are captured whole until they lose focus.

Press **Shift+Alt+S** to suspend or restore the selected pair of effects. Use **Ctrl+Shift+X** for upscaling and **Ctrl+Shift+F** for frame generation while the player is focused. Click the video first on pages with multiple controls. Both the popup and the dashboard also offer independent switches. Adaptive frame generation retains its FPS cap. Switching both effects off releases rendering resources. Existing AC and power restrictions still apply.

Frame generation has two types. **Adaptive frame gen** adds as many frames as it takes to reach a target FPS, or the display refresh rate with Auto. **Fixed** multiplies the frame rate of the video by 2× to 6×. Show FPS puts input / output FPS at the upper left. Scaling and Frame generation each have their own Show indicator switch for the badge at the upper right.

Aggressive now includes the former Experimental texture synthesis with reduced strength. It can invent fine patterns. Use Quality for more conservative processing.

Turn on Split preview and drag the divider on browser video, with or without the extension, or use the Original side slider. The desktop Image & video tab saves pictures as PNG and videos as MP4.

The browser renderer preserves the source resolution even when the player is smaller. **Source → Render** reports texture dimensions, while **Player** reports the on-screen video area. A larger render still has to fit within the player. For fast HD sources, Aggressive keeps the 16-channel network and the temporal and detail passes, and omits the mirrored second inference at frame intervals below 22 ms.

Native PQ and HLG video stay in the original player inline. On an HDR display the focused fullscreen player can use scRGB window capture after browser color conversion. The capture includes controls. Disable **Upscale native HDR in fullscreen** to keep the direct picture. Use the separate SDR path for RTX Video HDR.

For SDR conversion, enable HDR in Windows Display settings, RTX Video HDR in NVIDIA App → System → Video, and RTX Video HDR compatibility in the extension. **SDR video output** means FrameRefine sends the processed frames through a video element. Rounded clipping on the video wrapper can prevent the Windows video processor from receiving frames. The extension temporarily squares those corners during compatible playback. Check NVIDIA App for actual driver activation.

FG gain is estimated from browser presentation counts and the number of interpolated frames, excluding submissions that did not raise the presentation rate. Direct canvas output only exposes submissions. Refresh video tabs after an extension reload.

The bundled FSRCNNX weights are the default. The app builds without private datasets or training checkpoints.

## Build

Use Windows, PowerShell 7.5+, .NET 10 SDK and Node.js 24. In the repository root run `./tools/build.ps1`. The build verifies the upstream shader files, generates WGSL convolution data and icons, publishes a self-contained Windows app, then embeds the application and extension in the installer. Distribution files appear in `dist`. See [model attribution](extension/models/NOTICE.txt) for source and licensing details.

The desktop component detects foreground VLC and MPC-HC player windows. It uses Windows Graphics Capture, Direct3D 11 and a local WebView2 rendering surface. Both renderers use the same WebGPU reconstruction and interpolation code. Install the Microsoft Edge WebView2 Runtime for desktop-player processing. The desktop capture format follows the monitor's HDR state.

## Playback checks

Run `node tests/dynamic-fps.cjs` and `node tests/render-size.cjs` from the project root to check frame pacing and render sizes.

In a supported browser, focus a moving video below the display refresh rate and enable **Show FPS**. Toggle frame generation with **Ctrl+Shift+F**. The upper left counter shows source / output FPS after the first measurement interval. Pause, resume and enter fullscreen. Check that the counter hides on pause and that playback resumes with a moving picture. Toggle scaling with **Ctrl+Shift+X** to check interpolation alone.
