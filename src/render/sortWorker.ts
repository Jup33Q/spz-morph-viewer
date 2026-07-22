/**
 * Depth-sort worker (antimatter15-style architecture).
 *
 * The main thread owns rendering; this worker owns the splat center
 * positions of both morph models and, on request, sorts the N instances
 * (N = max(nA, nB)) back-to-front using the MORPHED center positions:
 *   center_i = mix(posA[i % nA], posB[i % nB], morphT)
 * Depth key = -viewZ (positive in front of the camera), quantized to 16 bit
 * over the observed [min, max] range, then a single-pass counting sort
 * (65536 buckets) emits instance indices far-to-near.
 */

const ctx = self as unknown as Worker;

interface SetPairMsg {
  type: 'setPair';
  posA: Float32Array;
  posB: Float32Array;
  nA: number;
  nB: number;
  n: number;
}
interface CommitMsg { type: 'commit'; }
interface SortMsg {
  type: 'sort';
  /** modelView matrix row 3 (column-major elements 2, 6, 10, 14) */
  row: [number, number, number, number];
  t: number;
}
type InMsg = SetPairMsg | CommitMsg | SortMsg;

let posA: Float32Array | null = null;
let posB: Float32Array | null = null;
let nA = 0;
let nB = 0;
let n = 0;

let depths = new Float32Array(0);
let keys = new Uint16Array(0);
let order = new Uint32Array(0);
const counts = new Uint32Array(65536);

ctx.onmessage = (e: MessageEvent<InMsg>) => {
  const m = e.data;
  if (m.type === 'setPair') {
    posA = m.posA;
    posB = m.posB;
    nA = m.nA;
    nB = m.nB;
    n = m.n;
    if (depths.length < n) {
      depths = new Float32Array(n);
      keys = new Uint16Array(n);
      order = new Uint32Array(n);
    }
    return;
  }
  if (m.type === 'commit') {
    // Morph finished: model B becomes the new model A.
    posA = posB;
    nA = nB;
    return;
  }
  if (m.type === 'sort' && posA && posB && n > 0) {
    const [m2, m6, m10, m14] = m.row;
    const t = m.t;
    const a = posA;
    const b = posB;

    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < n; i++) {
      const ia = (i % nA) * 3;
      const ib = (i % nB) * 3;
      const x = a[ia] + (b[ib] - a[ia]) * t;
      const y = a[ia + 1] + (b[ib + 1] - a[ia + 1]) * t;
      const z = a[ia + 2] + (b[ib + 2] - a[ia + 2]) * t;
      const d = -(m2 * x + m6 * y + m10 * z + m14);
      depths[i] = d;
      if (d < min) min = d;
      if (d > max) max = d;
    }

    counts.fill(0);
    const inv = 65535 / Math.max(max - min, 1e-9);
    for (let i = 0; i < n; i++) {
      const k = ((depths[i] - min) * inv) | 0;
      keys[i] = k;
      counts[k]++;
    }
    // Prefix sums from the top: counts[k] becomes the write offset for key k,
    // so higher keys (farther splats) come first (back-to-front).
    let acc = 0;
    for (let k = 65535; k >= 0; k--) {
      const c = counts[k];
      counts[k] = acc;
      acc += c;
    }
    for (let i = 0; i < n; i++) {
      order[counts[keys[i]]++] = i;
    }

    ctx.postMessage({ type: 'sorted', order: order.slice(0, n) });
  }
};
