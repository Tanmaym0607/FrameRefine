# AI cores for pictures and video files

Transformer for files on the AI cores of an RTX card. Live video does not use it.

**Parts**

- `desktop/AiModel.cs` turns `max.frt` into an ONNX model for one picture size, in 16 bits or FP8. No Python, no training, no calibration.
- `desktop/AiEngine.cs` talks to ONNX Runtime with TensorRT for RTX. `AiPackage` downloads both once (81 MB, pypi.org, checked with SHA-256) into `%LOCALAPPDATA%\FrameRefine\ai`.
- `desktop/AiWorker.cs` is the process `FrameRefine.exe --ai-engine`. Orders and answers are lines of JSON.
- `desktop/AiHost.cs` starts it and shares two blocks of memory between page, app and engine.
- `extension/ai.js` and `studio.js` are the page. Any failure goes on with `transformer.js` (WebGPU), also in the middle of a video.

**FP8**

Layers of blocks 0, 1 and 28 and the last collecting layer stay in 16 bits. All others use FP8 (E4M3) with one range for all layers: 16 for features, 0.5 for the two sides of the attention scores, 1 for their result. The unit of each weight is the best fitting of nine. 83% of the matrix work is FP8.

Loss against 32 bits on 11 test pictures, simulated on the processor:

| Recipe | Average | Damaged pictures |
| --- | --- | --- |
| Everything in FP8 | -0.38 dB | -0.60 dB |
| Used recipe | -0.02 dB | -0.05 dB |

**Sizes**

A video uses one model for its exact frame, up to 1152 x 1984 with borders. Pictures use one of four prepared sizes, because the engine is built once for each size. 3x and 4x run twice. If the card has too little memory or refuses FP8, smaller parts and then 16 bits follow. The engine closes after 90 seconds without work.

**Speed test**

`FrameRefine.exe --ai-test <folder>` compares the current model with other orders of the same sums (`AiPlan` in `AiModel.cs`). Nothing uses them outside the test yet. A name such as `fp8-a-512x512` is the kind of numbers, the order and the size.

| Order | What is different |
| --- | --- |
| a | Sets of 64 pixels are made once per attention, before its norm, by one Gather. Wide layers are 1 x 1 convolutions. Attention in 16 bits, in the order NVIDIA joins into one step |
| b | a, but attention is the ONNX operator Attention (opset 23) |
| c | a, but Transpose, Slice and Concat make the sets |
| d | a, but the wide layers are MatMul |

What helped alone is then tested together (`bd`), then with `enable_cuda_graph` (`replay`), then at 1152 x 1984. It stops after about 6 minutes, and `progress.txt` and `report.json` grow after every model.

The current model reads and writes 25 GB for one 512 x 512 part just to change the layout, order a 9 GB (no joined steps counted). Its FP8 attention cannot be joined: on RTX 50 cards that needs heads of 32 numbers, these have 16.
