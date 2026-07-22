/**
 * SPZ (Niantic compressed Gaussian splat) decoder.
 *
 * Format verified against the official reference implementation:
 * https://github.com/nianticlabs/spz  (src/cc/load-spz.cc)
 *
 * Two on-disk layouts exist:
 *  - Legacy (v1-v3): the WHOLE file is a single gzip stream. After gunzip the
 *    first 16 bytes are the header, followed by the packed attribute payload.
 *  - NGSP (v4+): raw 32-byte header with zstd streams. NOT supported here.
 *
 * Legacy 16-byte header (little endian):
 *   u32 magic          = 0x5053474E ("NGSP")
 *   u32 version        (2 in our files)
 *   u32 numPoints
 *   u8  shDegree
 *   u8  fractionalBits
 *   u8  flags
 *   u8  reserved
 *
 * Packed payload layout (in this exact order, see serializePackedGaussians):
 *   positions : 9 bytes / point  - 3x 24-bit fixed point, scale 1/(1<<fractionalBits)
 *   alphas    : 1 byte  / point  - sigmoid(alpha) * 255
 *   colors    : 3 bytes / point  - (f_dc * 0.15 + 0.5) * 255   (f_dc = SH DC coeff)
 *   scales    : 3 bytes / point  - (logScale + 10) * 16
 *   rotations : 3 bytes / point (v2) - xyz quaternion comps * 127.5 + 127.5
 *               4 bytes / point (v3+) - "smallest three" packed quaternion
 *   sh        : shDim*3 bytes / point (shDim = 0,3,8,15,24 for degree 0..4)
 *
 * SPZ stores coordinates in the RUB convention; we convert to the RDF
 * convention used by classic 3DGS PLY viewers:
 *   position (x, -y, -z),  quaternion (qx, -qy, -qz, qw)
 * (both frames are right-handed; the mapping is a 180 deg rotation about X).
 */

export interface GaussianData {
  count: number;
  shDegree: number;
  /** xyz positions, Float32 (3N) */
  positions: Float32Array;
  /** log-space scales, Float32 (3N) */
  scales: Float32Array;
  /** normalized quaternions in xyzw order, Float32 (4N) */
  rotations: Float32Array;
  /** linear rgb 0..1 (SH0 evaluated), Float32 (3N) */
  colors: Float32Array;
  /** sigmoided opacity 0..1, Float32 (N) */
  opacities: Float32Array;
  /** bounding box (post coordinate conversion) */
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
}

const SPZ_MAGIC = 0x5053474e; // "NGSP"
const SH_C0 = 0.28209479177387814;
const COLOR_SCALE = 0.15; // spz colorScale constant
const SQRT1_2 = 0.7071067811865476;

function shDimForDegree(degree: number): number {
  switch (degree) {
    case 0: return 0;
    case 1: return 3;
    case 2: return 8;
    case 3: return 15;
    case 4: return 24;
    default: throw new Error(`Unsupported SH degree: ${degree}`);
  }
}

async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  // DecompressionStream is available in all modern browsers and Node >= 18.
  // Copy the exact byte range: `data` may be a view into a larger buffer.
  const exact = data.slice();
  const stream = new Blob([exact.buffer as ArrayBuffer]).stream().pipeThrough(
    new DecompressionStream('gzip'),
  );
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

/** Decode v2 "first three" quaternion: xyz bytes, w = sqrt(1 - |xyz|^2) >= 0. */
function unpackQuaternionFirstThree(out: Float32Array, o: number, r: Uint8Array, p: number): void {
  const x = r[p] / 127.5 - 1;
  const y = r[p + 1] / 127.5 - 1;
  const z = r[p + 2] / 127.5 - 1;
  const w = Math.sqrt(Math.max(0, 1 - x * x - y * y - z * z));
  out[o] = x; out[o + 1] = y; out[o + 2] = z; out[o + 3] = w;
}

/** Decode v3+ "smallest three" packed quaternion (32-bit LE). */
function unpackQuaternionSmallestThree(out: Float32Array, o: number, r: Uint8Array, p: number): void {
  let comp = (r[p] | (r[p + 1] << 8) | (r[p + 2] << 16) | (r[p + 3] << 24)) >>> 0;
  const mask = (1 << 9) - 1;
  const iLargest = comp >>> 30;
  const q = [0, 0, 0, 0];
  let sumSquares = 0;
  for (let i = 3; i >= 0; --i) {
    if (i !== iLargest) {
      const mag = comp & mask;
      const negbit = (comp >>> 9) & 1;
      comp = comp >>> 10;
      let v = (SQRT1_2 * mag) / mask;
      if (negbit === 1) v = -v;
      q[i] = v;
      sumSquares += v * v;
    }
  }
  q[iLargest] = Math.sqrt(Math.max(0, 1 - sumSquares));
  out[o] = q[0]; out[o + 1] = q[1]; out[o + 2] = q[2]; out[o + 3] = q[3];
}

export async function decodeSpz(fileBytes: ArrayBuffer): Promise<GaussianData> {
  let data: Uint8Array = new Uint8Array(fileBytes);

  if (data[0] === 0x1f && data[1] === 0x8b) {
    // Legacy layout: the entire file (header included) is one gzip stream.
    data = await gunzip(data);
  } else if (data.length >= 4 &&
             (data[0] | (data[1] << 8) | (data[2] << 16) | (data[3] << 24)) === SPZ_MAGIC) {
    // Defensive variant: plain header followed by a gzipped payload.
    const header = data.slice(0, 16);
    const payload = await gunzip(data.subarray(16));
    const merged = new Uint8Array(16 + payload.length);
    merged.set(header, 0);
    merged.set(payload, 16);
    data = merged;
  } else {
    throw new Error('Not an SPZ file (bad magic / not gzipped)');
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== SPZ_MAGIC) throw new Error('Bad SPZ magic');
  const version = view.getUint32(4, true);
  const numPoints = view.getUint32(8, true);
  const shDegree = data[12];
  const fractionalBits = data[13];
  if (version < 1 || version > 3) {
    throw new Error(`Unsupported SPZ version ${version} (NGSP v4+ zstd not supported)`);
  }
  if (numPoints <= 0) throw new Error('Empty splat cloud');

  const shDim = shDimForDegree(shDegree);
  const rotBytes = version >= 3 ? 4 : 3;

  let offset = 16;
  const positionsBytes = numPoints * 9;
  const alphasBytes = numPoints;
  const colorsBytes = numPoints * 3;
  const scalesBytes = numPoints * 3;
  const rotationsBytes = numPoints * rotBytes;
  const shBytes = numPoints * shDim * 3;
  const total = offset + positionsBytes + alphasBytes + colorsBytes +
    scalesBytes + rotationsBytes + shBytes;
  if (data.length < total) {
    throw new Error(`Truncated SPZ payload: have ${data.length}, need ${total}`);
  }

  const positions = new Float32Array(numPoints * 3);
  const scales = new Float32Array(numPoints * 3);
  const rotations = new Float32Array(numPoints * 4);
  const colors = new Float32Array(numPoints * 3);
  const opacities = new Float32Array(numPoints);

  // --- positions: 3x 24-bit signed fixed point, little endian ---
  const posScale = 1 / (1 << fractionalBits);
  const bboxMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const bboxMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  {
    let p = offset;
    for (let i = 0; i < numPoints; i++) {
      for (let c = 0; c < 3; c++) {
        let fixed = data[p] | (data[p + 1] << 8) | (data[p + 2] << 16);
        if (fixed & 0x800000) fixed |= ~0xffffff; // sign extension
        let v = fixed * posScale;
        // RUB -> RDF: negate y and z
        if (c === 1 || c === 2) v = -v;
        positions[i * 3 + c] = v;
        if (v < bboxMin[c]) bboxMin[c] = v;
        if (v > bboxMax[c]) bboxMax[c] = v;
        p += 3;
      }
    }
  }
  offset += positionsBytes;

  // --- alphas: sigmoid(alpha)*255; byte/255 is already display opacity ---
  for (let i = 0; i < numPoints; i++) {
    opacities[i] = data[offset + i] / 255;
  }
  offset += alphasBytes;

  // --- colors: (f_dc*0.15 + 0.5)*255  ->  rgb = 0.5 + SH_C0 * f_dc ---
  for (let i = 0; i < numPoints * 3; i++) {
    const fdc = (data[offset + i] / 255 - 0.5) / COLOR_SCALE;
    const rgb = 0.5 + SH_C0 * fdc;
    colors[i] = rgb < 0 ? 0 : rgb > 1 ? 1 : rgb;
  }
  offset += colorsBytes;

  // --- scales: (logScale + 10) * 16 ---
  for (let i = 0; i < numPoints * 3; i++) {
    scales[i] = data[offset + i] / 16 - 10;
  }
  offset += scalesBytes;

  // --- rotations ---
  if (version >= 3) {
    for (let i = 0; i < numPoints; i++) {
      unpackQuaternionSmallestThree(rotations, i * 4, data, offset + i * 4);
    }
  } else {
    for (let i = 0; i < numPoints; i++) {
      unpackQuaternionFirstThree(rotations, i * 4, data, offset + i * 3);
    }
  }
  // RUB -> RDF: negate qy and qz (180 deg rotation about X conjugation).
  // Also re-normalize: v2 quantization can push |q| slightly above 1
  // (when x^2+y^2+z^2 > 1 after rounding, w clamps to 0), and the
  // morph shader's slerp requires unit quaternions.
  for (let i = 0; i < numPoints; i++) {
    rotations[i * 4 + 1] = -rotations[i * 4 + 1];
    rotations[i * 4 + 2] = -rotations[i * 4 + 2];
    const o = i * 4;
    const n = Math.hypot(rotations[o], rotations[o + 1], rotations[o + 2], rotations[o + 3]);
    if (n > 1e-8 && Math.abs(n - 1) > 1e-6) {
      const inv = 1 / n;
      rotations[o] *= inv;
      rotations[o + 1] *= inv;
      rotations[o + 2] *= inv;
      rotations[o + 3] *= inv;
    }
  }

  return {
    count: numPoints,
    shDegree,
    positions,
    scales,
    rotations,
    colors,
    opacities,
    bboxMin,
    bboxMax,
  };
}
