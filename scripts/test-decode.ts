/**
 * Node-side sanity check for the SPZ decoder against the real files.
 * Run: npm run test:decode
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeSpz } from '../src/spz/decoder.ts';

const dir = join(import.meta.dirname, '..', 'public', 'splats');
const files = [
  'ComfyUI_00001.spz',
  'ComfyUI_00002.spz',
  'ComfyUI_00003.spz',
  'ComfyUI_00004.spz',
];

for (const f of files) {
  const buf = await readFile(join(dir, f));
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  const t0 = performance.now();
  const g = await decodeSpz(ab);
  const ms = (performance.now() - t0).toFixed(0);

  // quaternion norm check on a sample
  let minNorm = Infinity, maxNorm = -Infinity;
  for (let i = 0; i < g.count; i += 997) {
    const x = g.rotations[i * 4], y = g.rotations[i * 4 + 1],
      z = g.rotations[i * 4 + 2], w = g.rotations[i * 4 + 3];
    const n = Math.hypot(x, y, z, w);
    if (n < minNorm) minNorm = n;
    if (n > maxNorm) maxNorm = n;
  }
  let minOp = Infinity, maxOp = -Infinity, sumOp = 0;
  for (let i = 0; i < g.count; i++) {
    const o = g.opacities[i];
    if (o < minOp) minOp = o;
    if (o > maxOp) maxOp = o;
    sumOp += o;
  }
  const extent = g.bboxMax.map((v, i) => (v - g.bboxMin[i]).toFixed(3));

  console.log(`\n== ${f}  (decoded in ${ms} ms)`);
  console.log(`  count       : ${g.count.toLocaleString()}  shDegree=${g.shDegree}`);
  console.log(`  bbox min    : [${g.bboxMin.map(v => v.toFixed(3))}]`);
  console.log(`  bbox max    : [${g.bboxMax.map(v => v.toFixed(3))}]`);
  console.log(`  extent      : [${extent}]`);
  console.log(`  quat |q|    : ${minNorm.toFixed(4)} .. ${maxNorm.toFixed(4)} (expect ~1)`);
  console.log(`  opacity     : ${minOp.toFixed(4)} .. ${maxOp.toFixed(4)}, mean ${(sumOp / g.count).toFixed(4)}`);
  console.log(`  scale[0..2] : ${g.scales[0].toFixed(3)}, ${g.scales[1].toFixed(3)}, ${g.scales[2].toFixed(3)} (log space)`);
  console.log(`  color[0..2] : ${g.colors[0].toFixed(3)}, ${g.colors[1].toFixed(3)}, ${g.colors[2].toFixed(3)}`);
  console.log(`  pos[0]      : ${g.positions[0].toFixed(4)}, ${g.positions[1].toFixed(4)}, ${g.positions[2].toFixed(4)}`);
  console.log(`  rot[0]      : ${[0,1,2,3].map(k => g.rotations[k].toFixed(4))}`);
}
console.log('\nAll decodes OK');
