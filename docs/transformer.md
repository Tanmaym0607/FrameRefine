# Experimental image transformer

A second image upscaler next to the FSRCNNX network. It sees more of the picture and rebuilds detail the network cannot. Status: experimental, still images only.

## Goals

- Better pictures than the CNN on images the model has never seen, measured before it is offered.
- Use distant parts of the picture as evidence: repeated windows, letters, fabric.
- One preset that rebuilds missing detail as a plausible guess.

Not goals: live video, replacing the CNN, training on compressed video as if it were perfect.

The CNN, its presets, the video renderer and the Image processing tab stay as they are.

## Approaches

| Approach | Trade-off |
|---|---|
| **New transformer trained from scratch (chosen)** | Own design and weights, longest training |
| Fine-tune a published transformer | Quicker, but another design and a licence to follow |
| Small transformer after the CNN | Quickest, limited by what the CNN already lost |

## Model

Input RGB, output RGB at 2×. The network predicts the difference to the repeated input pixel. 4× runs it twice. 3× scales the 4× result down.

A group holds two blocks. Every block is attention followed by a gated feed-forward layer with a 3 × 3 depthwise convolution.

1. **Near attention.** 8 × 8 windows, moved by half a window in every other group.
2. **Far attention.** 64 tokens spread over 64 × 64 pixels, 8 pixels apart, moved by half an area in every other group. Same cost as near attention, eight times the reach.
3. **Pattern memory.** After the two blocks each pixel looks up 64 learned patterns and adds what fits.

| Model | Channels | Groups | Training goal |
|---|---|---|---|
| Efficient | 32 | 2 | Faithful |
| Balanced | 48 | 4 | Faithful |
| Max Quality | 64 | 6 | Faithful |
| Aggressive | 64 | 6 | Max Quality, trained further to rebuild detail |

The faithful models learn from the pixel difference and the difference of the frequency spectrum. Aggressive adds a discriminator, which rewards texture that looks real. Its detail is a guess. Faces and small text can come out wrong.

## Data

[DF2K_BHI](https://huggingface.co/datasets/Phips/DF2K_BHI) by Philip Hofmann, CC BY 4.0: 12,639 sharp tiles of 512 × 512. Extra frames come from Big Buck Bunny and Sintel (Blender Foundation, CC BY 3.0) and drawn text charts. The small input is made from the sharp tile: half of them plainly reduced, half with blur, noise and JPEG compression. YouTube clips are compressed, so they only serve as test pictures.

250 tiles are held out by position in the archive and never trained on.

## Rule for offering a model

The report compares the model with bicubic and with the 16-channel CNN on the held-out tiles, on clean and on damaged input. A model that does not beat the CNN is marked as such in the app.

## In the app

The Experimental tab has three menus: Architecture (Transformer, CNN), Model and Scale. CNN runs the existing presets. The transformer runs in its own WebGPU module and reads its weights from `%LOCALAPPDATA%\FrameRefine\transformer`. A model without weights is shown as not trained yet.
