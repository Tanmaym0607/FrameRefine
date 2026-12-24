// Build-time port of igv's FSRCNNX 1.1 GLSL passes. Preserve column-major
// weights, offset convention, residual connections and subpixel ordering.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// Both networks run with weights that were trained further. The original files,
// e800dbc5c1c95185cc82216c597724533ff5f2880179f256eef600f03e8dc2ae and
// d5a24a271e5d9a3f7f7a053b150c460a44c25b3cf7f770857d57cc3a2e1c9965,
// lie next to them and work here as well.
const digests = {
  8: ['-FrameRefine','d41281f74d98ab31e48e915f1476126d3bc0d7faed09b445d2ec0eee78e8b3cc'],
  16: ['-FrameRefine','dc49ec63520095600c1f686ec2a5265c9f11f4dd2c7b9f95fee7a10c998fa752']
};
const models = {};
for (const [channels, [version, digest]] of Object.entries(digests)) {
  const file = 'extension/models/FSRCNNX_x2_' + channels + '-0-4-1' + version + '.glsl';
  const source = readFileSync(file);
  if (createHash('sha256').update(source).digest('hex') !== digest)
    throw new Error('Unexpected model checksum in ' + file);
  const blocks = source.toString().split('//!HOOK LUMA').slice(1);
  const aggregation = blocks.pop();
  if (!aggregation.includes('index.x * 2 + index.y')) throw Error('Unsupported pixel shuffle');
  models[channels] = blocks.map(block => {
    const name = block.match(/\/\/!SAVE (\w+)/)[1];
    const inputs = Array.from(block.matchAll(/\/\/!BIND (\w+)/g), match => match[1]);
    const code = block.slice(block.indexOf('vec4 res'), block.indexOf('return '))
      .replace('vec4 res','var res')
      .replaceAll('vec4(', 'vec4f(')
      .replace(/mat4(?:x4)?\(/g, 'mat4x4f(')
      .replace(/float\(LUMA_texOff\(vec2\(([^)]+)\)\)\)/g, 'read0(p+vec2i($1)).x')
      .replace(/(\w+)_texOff\((?:vec2\(([^)]+)\)|0)\)/g, (_, key, offset) =>
        'read' + inputs.indexOf(key) + '(p+vec2i(' + (offset || '0') + '))');
    if (code.includes('texOff') || code.includes('read-1')) throw Error('Unsupported convolution');
    modelsCount(code, inputs);
    return {name, inputs, code};
  });
}
function modelsCount(code, inputs) {
  for (const i of inputs.keys()) {
    if (!code.includes('read'+i+'(')) throw Error('Unbound input');
  }
}
const header = '// FSRCNNX © 2017-2021 igv, LGPL-3.0-or-later. Adapted to WGSL and trained further by FrameRefine. See models/.\n';
writeFileSync('extension/models.js', header+'globalThis.FrameRefineModels = '+JSON.stringify(models,null,2)+';\n');
