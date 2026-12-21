# Local Lossless Scaling integration

FrameRefine uses the installed native engine. Its renderer, neural weights and frame pacing remain in the user's Steam installation. The adapter targets the x64 LosslessScaling.dll frontend version 3.3.0.0 and the exact Lossless.dll digest recorded in LsfgNative.cs. The loader rejects unknown builds.

The managed frontend's P/Invoke metadata supplies the C calling convention, parameter order, callback and return types. The managed ApplyProfileToCore method passes multiplier and target as floats, flow scale as an integer, followed by cursor, presentation and capture options. The worker uses Init, ApplySettings, Activate with a foreground window handle and UnInit. Status 2 with error 0 confirms activation. Status 0 indicates deactivation. A callback is no measurement of achieved frame rate. Use Show preset and FPS to read the engine's own counter.

| Profile field | Mapping |
|---|---|
| Scaling | Off (0) |
| Generation | LSFG 4.0 (1), balanced size (0) |
| Fixed | Mode 0, 2× through 6× |
| Adaptive | Mode 1, target FPS or Windows display frequency |
| Flow scale | 25% through 100% |
| Capture | WGC (0) or DXGI (1), queue target 1 |
| Presentation | Default sync, 1–3 frame latency, G-Sync support, optional HDR and native FPS counter |
| GPU, display, crop | Automatic, automatic, zero crop |

The coordinator accepts one focused fullscreen local player at a time. Browsers use the built-in interpolator even when LSFG is selected for local players. This avoids a second capture surface covering the browser. A worker process owns native resources until its parent closes the input pipe. A change to the target or capture settings tears down that session. The adapter leaves the official settings XML, driver settings and Steam files alone. Close the separate tray app before activating LSFG.

The --lsfg-worker entry point is for the coordinator, with no custom DLL path or command strings.
