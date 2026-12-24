<div align="center">

<img src="extension/128.png" alt="" width="88">

# FrameRefine AI Upscaler

**Sharper, smoother video on your own graphics card.**<br>
AI upscaling and frame generation for browser videos, desktop players, pictures and video files on Windows.

**[Download](https://github.com/Tanmaym0607/FrameRefine/releases)** · [Get started](#get-started) · [Models](#the-models) · [Build](#build)

</div>

![The same detail enlarged with bicubic, the CNN, Transformer Lite and the full Transformer](docs/images/hero.webp)

<sub>A held-out test photo and drawn text, enlarged 2× by the real models. Higher dB means closer to the original. The full Transformer is for files and its weights are not part of the download. Photo: [DF2K_BHI](https://huggingface.co/datasets/Phips/DF2K_BHI) by Philip Hofmann, CC BY 4.0. [How the comparisons were made](docs/images/CREDITS.md)</sub>

## What it does

- **Upscales live video** in Chrome, Edge, Brave, Opera, Vivaldi, Firefox, VLC and MPC-HC. The extension for Chromium browsers is optional.
- **Generates frames** up to a target FPS or the refresh rate of your display, or by a fixed 2× to 6×.
- **Converts files.** Pictures become PNG, videos become MP4 at 2× to 4× with the original sound.
- **Shows the difference.** Drag the split divider over the video to compare with the original.
- **Runs on your PC.** Video frames stay in memory and are not uploaded.
- **Stays out of the way.** It stops about a second after you switch to another window and frees its GPU memory.

<p align="center"><img src="docs/images/app.png" alt="The Playback tab with frame generation and scaling" width="760"></p>

## Get started

1. Download **FrameRefine-Setup.exe** from the [newest release](https://github.com/Tanmaym0607/FrameRefine/releases) and run it on 64-bit Windows. The installer is not signed, so Windows may warn about it.
2. Play a video in your browser.
3. Press **Shift+Alt+S** to scale it, and again to stop.

For the best picture, also load the extension. [The setup guide](Setup.html) shows how. It gives FrameRefine the original frames directly.

| Shortcut | What it does |
| --- | --- |
| **Shift+Alt+S** | Scale the window in front, or stop |
| **Ctrl+Shift+X** | Upscaling on or off |
| **Ctrl+Shift+F** | Frame generation on or off |
| **Ctrl+Alt+F8** | The same, if another program uses Shift+Alt+S |

## The models

| | Used for | Weights | Time for a 1080p frame* | In the download |
| --- | --- | --- | --- | --- |
| **CNN** | Live video and files | 10,692 | 2.36 ms | Yes |
| **Transformer Lite** | Live video up to 1440p, and files | 180,400 | 7.41 ms | Yes |
| **Transformer** | Pictures and video files | 544,220 | Not for live video | No |

<sub>* The network alone on an RTX 5060 laptop. The whole path in live video takes longer.</sub>

Brightness accuracy in dB on test pictures that training never used, from the training comparison. Higher is better:

| Network alone | Clean | Damaged | Text | Small text | Noisy | Moving |
| --- | --- | --- | --- | --- | --- | --- |
| Original CNN | 33.93 | 29.28 | 33.15 | 19.14 | 21.88 | 29.11 |
| Balanced, original | 33.72 | 29.26 | 32.88 | 18.99 | 22.09 | 29.04 |
| Balanced, trained | 33.72 | 29.56 | 33.29 | 19.85 | 23.24 | 29.13 |
| Trained CNN | 34.12 | 29.69 | 33.94 | 20.21 | 23.58 | 29.39 |
| Transformer Lite | 34.31 | 30.13 | 35.41 | 21.02 | 26.39 | 30.45 |
| Transformer | **35.64** | **31.39** | **39.23** | **22.54** | **28.05** | **30.73** |

### CNN: trained further

The CNN is FSRCNNX by igv, with 16 channels in Quality and Aggressive and 8 in Balanced. FrameRefine trained the weights of both further, at the same size. Edges get fewer steps and noise stands out less.

![Bicubic, original CNN, trained CNN and ground truth](docs/images/cnn.webp)

<sub>Photos: DF2K_BHI by Philip Hofmann, CC BY 4.0. Text drawn for this project. [Details](docs/images/CREDITS.md)</sub>

- **Quality:** the network alone gains 0.2 dB on clean and 1.7 dB on noisy pictures. That closes 18% of the gap between the original CNN and the full Transformer.
- **In the app the gain is smaller.** The Aggressive mode already sharpens and cleans up. On our test video the new weights add 0.14 dB, or 0.08 dB when the video is badly compressed.
- **Efficient has no network:** 96 small filters follow the direction, strength and clearness of each edge. Before 1.20 it used one fixed cubic filter.
- **Not better every time:** of ten clean crops from the training report, the trained network wins on seven.
- **Speed:** 2.36 ms instead of 2.29 ms for a 1080p frame.

**CNN** has the modes Adaptive, Efficient, Balanced, Quality and Aggressive, and never uses Lite. Aggressive now includes the former Experimental texture synthesis with reduced strength. It can invent fine patterns. Use Quality for more conservative processing.

### Transformer Lite: for live video

Lite is a small model for video while it plays. It also looks at its last result, moved along the motion, so the picture flickers less.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/lite-architecture-dark.svg">
  <img src="docs/images/lite-architecture-light.svg" alt="Transformer Lite: packing, detail layers at half size, seven gated blocks at quarter size, and back up to twice the size" width="100%">
</picture>

It keeps the gated blocks of a transformer and leaves out attention. We trained one version with attention and one without. The one without was better and faster, so that is the one in the app.

![Bicubic, CNN, Transformer Lite and ground truth](docs/images/lite.webp)

<sub>One frame without the memory of the last one. Photos: DF2K_BHI by Philip Hofmann, CC BY 4.0. [Details](docs/images/CREDITS.md)</sub>

| Mode | What it does |
| --- | --- |
| **Always on** | Keeps Lite, whatever it costs |
| **Adaptive** | Uses the CNN while Lite takes longer per frame than the video and frame generation leave |

- **Quality:** Lite closes 40% of the gap between the original CNN and the full Transformer. In the Aggressive mode it adds 0.82 dB on our test video, or 0.33 dB when the video is badly compressed.
- **Speed:** 7.41 ms for a 1080p frame on its own. In a real fullscreen HDR video we measured about 16 ms on an RTX 5060 laptop. A 60 FPS video leaves 16.7 ms, so 60 FPS with frame generation usually needs the CNN there. We are working on this.

### Transformer: for pictures and video files

The full **Transformer** works in the **Image & video** tab, where quality matters more than time. It compares each pixel with its surroundings, both close by and further away, so repeated windows, letters and fabric help each other.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/transformer-architecture-dark.svg">
  <img src="docs/images/transformer-architecture-light.svg" alt="Transformer: a 3 by 3 layer, six groups of near attention, far attention and pattern memory, and twice the size at the end" width="100%">
</picture>

<sub>The dots are simplified. Both kinds of attention compare 64 pixels at a time.</sub>

![Bicubic, CNN, Transformer and ground truth](docs/images/transformer.webp)

<sub>Photos: DF2K_BHI by Philip Hofmann, CC BY 4.0. [Details](docs/images/CREDITS.md)</sub>

It was trained for 13.3 hours on an RTX 5060 laptop. [The design](docs/transformer.md) has more detail.

**The weights of the full Transformer are not included in the download.** The app reads them from `%LOCALAPPDATA%\FrameRefine\transformer`. Without them, files use the CNN or Transformer Lite.

**Image & video** offers the Transformer and Transformer Lite, which have no modes there, and the CNN with its four modes. Videos are converted to MP4 at 2×–4× with the original sound. The place is chosen before anything is written, an unfinished file is deleted, and a conversion can be paused. HDR videos are not supported yet.

### FP8 on the AI cores of RTX cards

FP8 stores numbers in 8 bits instead of 16. The AI cores of RTX 40 and 50 cards can calculate with it directly.

| | FP8 in the app | What we measured on an RTX 5060 laptop |
| --- | --- | --- |
| **Transformer** | Yes, for pictures and video files | 614 ms instead of 709 ms in 16-bit |
| **Transformer Lite** | No, it runs in 16-bit | 12.2 to 15.3 ms and a wrong picture, instead of 10.9 ms in 16-bit |

- **Transformer:** 83% of the matrix work runs in FP8. The sensitive layers stay in 16-bit. In a simulation on 11 test pictures this cost 0.02 dB on average. If the card refuses FP8, 16-bit takes over, and then the normal graphics path. [How it works](docs/ai-engine.md)
- **Transformer Lite:** convolutions in FP8 came out wrong and slow on our card, while matrix multiplications were right and fast. Lite is mostly convolutions, so it stays in 16-bit on the normal graphics cores. We also tried a small model made only for FP8. It was fast, but its quality was too low, so it is not in the app.

## Using it

### Browser video without the extension

While scaling is on, FrameRefine finds playing videos in the foreground Chrome, Edge, Brave, Opera, Vivaldi or Firefox window, in normal and fullscreen windows. It watches which part of the window keeps changing, snaps to the edges of the picture and draws the enhanced picture over it. Frames stay in memory. Turn off **Enhance players and browsers without the extension** to stop this.

FrameRefine keeps playback smooth on its own here. When the graphics card cannot keep up, it drops extra passes first and then uses a lighter preset. The badge shows the preset in use.

Press **Shift+Alt+S** to scale the window in front at once, and again to stop. A short message confirms it.

The browser has already enlarged the video when FrameRefine captures it. FrameRefine works out the original size, such as 640 × 360, computes the original frame back and gives that to the model. Buttons and subtitles stay as they are. The status line shows the size it found. The extension receives the original frames directly, which also works when a driver enlarges the video in its own way. When the extension reports a video, capture steps aside. Protected video appears black to screen capture and stays untouched. Detection needs movement, so a still scene can take a moment to start. The picture stays while the FrameRefine window is open, so setting changes are visible right away. If nothing appears, `browser-status.json` in `%LOCALAPPDATA%\FrameRefine` says whether a video was found and which program covers it.

### Background videos

FrameRefine works on the video you are using. About a second after another window comes to the front, such as a game, or after the browser is minimized, enhancement stops and its GPU memory is released. The video keeps playing as it is. Enhancement returns when you switch back to it. The FrameRefine window does not count as another window, so settings can be changed while watching.

### Controls

Press **Scale** in the desktop window or the extension popup, then switch to your video or game. After five seconds FrameRefine scales the window in front. Press **Unscale** to stop, or the button again during the countdown to cancel. **Shift+Alt+S** and **Ctrl+Alt+F8** do the same at once. FrameRefine always starts paused, also with Windows and after an update. After you press Scale, browser videos and supported players are picked up automatically until you press Unscale or quit. Other windows are captured whole until they lose focus.

**Shift+Alt+S** starts and stops the selected pair of effects. If another program owns that shortcut, FrameRefine shows **Ctrl+Alt+F8** instead. Use **Ctrl+Shift+X** for upscaling and **Ctrl+Shift+F** for frame generation while the player is focused. Click the video first on pages with multiple controls. Both the popup and the dashboard also offer independent switches. Adaptive frame generation retains its FPS cap. Switching both effects off releases rendering resources. While FrameRefine is paused, these two shortcuts start their effect, and changed settings wait for the next Scale. Existing AC and power restrictions still apply.

Frame generation has two types. **Adaptive frame gen** adds as many frames as it takes to reach a target FPS, or the display refresh rate with Auto. **Fixed** multiplies the frame rate of the video by 2× to 6×. Show FPS puts input / output FPS at the upper left. Scaling and Frame generation each have their own Show indicator switch for the badge at the upper right.

**Save compute at native resolution** leaves a video as it is when it already has at least as many pixels as the player. It is not cleaned up or sharpened, so the graphics card can rest, and frame generation still works. It is off by default. Without the extension the size of a video is often unknown. Such a video is still cleaned up.

Turn on Split preview and drag the divider on browser video, with or without the extension, or use the Original side slider. The desktop Image & video tab saves pictures as PNG and videos as MP4.

### Settings and updates

The **Settings** tab holds power, FPS display, startup, video sources and updates.

With **Update automatically** on, FrameRefine asks GitHub every 30 minutes whether a newer release exists, downloads the installer in the background and checks it against the SHA-256 digest that GitHub lists. It installs after a minute without a playing video, a fullscreen app or an open FrameRefine window, then starts again in the tray. Browsers load the new extension files on their own. Previews count as releases. **Check now** works with automatic updates off as well. FrameRefine contacts GitHub only for this. The optional AI engine for files is downloaded once from pypi.org when you first use it.

An update replaces the program's own files. Other files and folders in the install folder stay. The replaced files are kept in `%LOCALAPPDATA%\FrameRefine\updates\previous`, and `update.log` next to it records each update. If anything fails, the old files go back. The installer is not signed, so an update is as trustworthy as the GitHub account that publishes it.

<details>
<summary><b>HDR and RTX Video HDR</b></summary>

Native PQ and HLG video stay in the original player inline. On an HDR display the focused fullscreen player can use scRGB window capture after browser color conversion. The capture includes controls. Disable **Upscale native HDR in fullscreen** to keep the direct picture. Use the separate SDR path for RTX Video HDR.

For SDR conversion, enable HDR in Windows Display settings, RTX Video HDR in NVIDIA App → System → Video, and RTX Video HDR compatibility in the extension. **SDR video output** means FrameRefine sends the processed frames through a video element. Rounded clipping on the video wrapper can prevent the Windows video processor from receiving frames. The extension temporarily squares those corners during compatible playback. Check NVIDIA App for actual driver activation.

</details>

<details>
<summary><b>Sizes and FPS figures</b></summary>

The browser renderer preserves the source resolution even when the player is smaller. **Source → Render** reports texture dimensions, while **Player** reports the on-screen video area. A larger render still has to fit within the player. For fast HD sources, Aggressive keeps the 16-channel network and the temporal and detail passes, and omits the mirrored second inference at frame intervals below 22 ms.

FG gain is estimated from browser presentation counts and the number of interpolated frames, excluding submissions that did not raise the presentation rate. Direct canvas output only exposes submissions. Refresh video tabs after an extension reload.

</details>

<details>
<summary><b>Unattended installation and other browsers</b></summary>

The installer creates a per-user Start menu shortcut and registers the native messaging host for Brave, Chrome, Edge and Chromium. Load the same unpacked extension into each compatible browser profile. The settings window closes to the tray.

For unattended installation with a quiet tray launch at sign-in, run `FrameRefine-Setup.exe --install --startup`. This installs the files and shortcuts for the current Windows user. Start the installed app with `--tray` for the current session. Browser extension loading remains a separate step. Other desktop Chromium distributions need Manifest V3, native messaging, hardware WebGPU and a compatible video surface. For a browser with a separate documented Windows native host registry root, run the installed `Register-ChromiumBrowser.ps1 -BrowserRoot 'Vendor\Product'` with that browser's actual root under HKCU\Software.

</details>

## Build

Use Windows, PowerShell 7.5+, .NET 10 SDK and Node.js 24. In the repository root run `./tools/build.ps1`. The build verifies the upstream shader files, generates WGSL convolution data and icons, publishes a self-contained Windows app, then embeds the application and extension in the installer. Distribution files appear in `dist`. See [model attribution](extension/models/NOTICE.txt) for source and licensing details.

The desktop component detects foreground VLC and MPC-HC player windows. It uses Windows Graphics Capture, Direct3D 11 and a local WebView2 rendering surface. Both renderers use the same WebGPU reconstruction and interpolation code. Install the Microsoft Edge WebView2 Runtime for desktop-player processing. The desktop capture format follows the monitor's HDR state.

The app builds without private datasets or training checkpoints.

### Playback checks

Run `node tests/dynamic-fps.cjs` and `node tests/render-size.cjs` from the project root to check frame pacing and render sizes.

In a supported browser, focus a moving video below the display refresh rate and enable **Show FPS**. Toggle frame generation with **Ctrl+Shift+F**. The upper left counter shows source / output FPS after the first measurement interval. Pause, resume and enter fullscreen. Check that the counter hides on pause and that playback resumes with a moving picture. Toggle scaling with **Ctrl+Shift+X** to check interpolation alone.

## Credits and licences

- The CNN is [FSRCNNX](https://github.com/igv/FSRCNN-TensorFlow/releases/tag/1.1) by igv, LGPL-3.0-or-later. The further trained weights use the same licence. See [the notice](extension/models/NOTICE.txt).
- Training data: [DF2K_BHI](https://huggingface.co/datasets/Phips/DF2K_BHI) by Philip Hofmann (CC BY 4.0), Big Buck Bunny and Sintel (Blender Foundation, CC BY 3.0) and drawn text.
- [Mediabunny](https://github.com/Vanilagy/mediabunny) reads and writes video files, MPL-2.0.
- Other libraries: [notices](desktop/Notices.txt). Pictures on this page: [credits](docs/images/CREDITS.md).
