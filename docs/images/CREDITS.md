# Picture credits

The photo tiles in `hero.webp`, `cnn.webp`, `lite.webp` and `transformer.webp` come from [DF2K_BHI](https://huggingface.co/datasets/Phips/DF2K_BHI) by Philip Hofmann, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Changes: cropped, halved, partly damaged with blur, noise and JPEG compression, enlarged again by the named method, magnified without smoothing and labelled.

The text samples were drawn for this project with the DejaVu Sans font. The architecture diagrams and `app.png`, a screenshot of FrameRefine, belong to this project.

## How the comparisons were made

- The photos are 256 × 256 crops of tiles that were kept out of training. The training report picks its tiles by their position in the archive. The figures use the ones without people.
- **Clean** means halved by averaging. **JPEG and noise** adds blur, noise and JPEG compression by the training recipe with a fixed random seed.
- Every output comes from running the real weights: `FSRCNNX_x2_16-0-4-1.glsl` (original CNN), `FSRCNNX_x2_16-0-4-1-FrameRefine.glsl` (trained CNN), `lite.frl` (Transformer Lite on one frame, without memory) and the 13.32 hour version of the full Transformer. Nothing was retouched.
- The CNN is shown as the bare network. The app's modes add sharpening and further steps.
- The dB value is the PSNR of the brightness over the whole crop without its outer 8 pixels. A panel shows 128 × 128 pixels of it.
