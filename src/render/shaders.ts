/**
 * Custom 3D Gaussian splat shaders with dual-model morph support.
 *
 * Rendering approach follows the classic 3DGS pipeline (as popularized by
 * antimatter15's webgl viewer): each gaussian is drawn as a billboard quad,
 * the 3D covariance Sigma = R S S^T R^T is projected to a 2D screen-space
 * covariance through the Jacobian of the perspective projection, and the
 * quad is stretched along the 2D eigen-axes. A low-pass term (+0.3 px) is
 * added to the diagonal to avoid aliasing of sub-pixel splats.
 *
 * Morph: two full attribute sets (A and B) live in float textures. The
 * vertex shader fetches both, then blends with uniform uMorphT:
 *   - position / log-scale / color / opacity : linear mix
 *   - rotation quaternion                    : slerp with shortest-path
 *     correction (negate when dot < 0) and an nlerp fallback
 *     (normalize(mix)) when the quaternions are nearly parallel, to avoid
 *     division by sin(theta) ~ 0. The result is always normalized.
 *
 * Unequal point counts: the instance index i (0..N-1, N = max(nA, nB))
 * maps to gaussian (i % nA) / (i % nB) of each model. Instances beyond the
 * smaller model's own count are "duplicates"; their weight fades
 * (wA -> wB across the morph) so duplicated splats fade in/out instead of
 * popping.
 *
 * Splat data is fetched via texelFetch from RGBA32F DataTextures:
 *   posTex : (pos.xyz, opacity)
 *   sclTex : (logScale.xyz, unused)
 *   rotTex : (quat xyzw)
 *   colTex : (rgb, unused)
 */

export const vertexShader = /* glsl */ `
uniform sampler2D uPosA;
uniform sampler2D uPosB;
uniform sampler2D uSclA;
uniform sampler2D uSclB;
uniform sampler2D uRotA;
uniform sampler2D uRotB;
uniform sampler2D uColA;
uniform sampler2D uColB;

uniform float uMorphT;
uniform int uCountA;
uniform int uCountB;
uniform int uTexWidthA;
uniform int uTexWidthB;
uniform vec2 uFocal;    // focal length in pixels (fx, fy)
uniform vec2 uViewport; // drawing buffer size in pixels
uniform float uFixedSize; // debug: >0 forces every splat to this pixel radius
uniform float uSolid;     // debug: >0.5 forces rgb=white, opacity=1

in float aOrder;        // sorted instance index for this draw slot

out vec4 vColor;
out vec2 vPosition;

// Shortest-path slerp with nlerp fallback for near-parallel inputs.
vec4 quatSlerp(vec4 qa, vec4 qb, float t) {
  float d = dot(qa, qb);
  vec4 b = qb;
  if (d < 0.0) { b = -qb; d = -d; }        // shortest path
  if (d > 0.9995) {
    return normalize(mix(qa, b, t));        // nlerp fallback, no division by ~0
  }
  float theta = acos(clamp(d, -1.0, 1.0));
  float sinTheta = sin(theta);
  float wa = sin((1.0 - t) * theta) / sinTheta;
  float wb = sin(t * theta) / sinTheta;
  return normalize(wa * qa + wb * b);       // re-normalized for safety
}

mat3 quatToMat3(vec4 q) {
  float x = q.x, y = q.y, z = q.z, w = q.w;
  return mat3(
    1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y + w * z), 2.0 * (x * z - w * y),
    2.0 * (x * y - w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z + w * x),
    2.0 * (x * z + w * y), 2.0 * (y * z - w * x), 1.0 - 2.0 * (x * x + y * y)
  );
}

void main() {
  int inst = int(aOrder + 0.5);
  int idxA = inst - (inst / uCountA) * uCountA; // inst % uCountA
  int idxB = inst - (inst / uCountB) * uCountB; // inst % uCountB
  ivec2 tcA = ivec2(idxA - (idxA / uTexWidthA) * uTexWidthA, idxA / uTexWidthA);
  ivec2 tcB = ivec2(idxB - (idxB / uTexWidthB) * uTexWidthB, idxB / uTexWidthB);

  vec4 posA = texelFetch(uPosA, tcA, 0);
  vec4 posB = texelFetch(uPosB, tcB, 0);
  vec4 sclA = texelFetch(uSclA, tcA, 0);
  vec4 sclB = texelFetch(uSclB, tcB, 0);
  vec4 rotA = texelFetch(uRotA, tcA, 0);
  vec4 rotB = texelFetch(uRotB, tcB, 0);
  vec4 colA = texelFetch(uColA, tcA, 0);
  vec4 colB = texelFetch(uColB, tcB, 0);

  float t = uMorphT;

  // Fade duplicated instances of the smaller model in/out.
  float wA = inst < uCountA ? 1.0 : 0.0;
  float wB = inst < uCountB ? 1.0 : 0.0;
  float weight = mix(wA, wB, t);

  vec3 center = mix(posA.xyz, posB.xyz, t);
  float opacity = mix(posA.w, posB.w, t) * weight;
  vec3 logScale = mix(sclA.xyz, sclB.xyz, t);   // mix in log space, exp below
  vec4 rot = quatSlerp(rotA, rotB, t);
  vec3 rgb = mix(colA.xyz, colB.xyz, t);

  if (uSolid > 0.5) { rgb = vec3(1.0); opacity = 1.0; }

  vec4 cam = modelViewMatrix * vec4(center, 1.0);

  // Cull splats behind / too close to the camera.
  if (cam.z > -0.2) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vColor = vec4(0.0);
    vPosition = vec2(0.0);
    return;
  }

  vec4 pos2d = projectionMatrix * cam;

  // Debug: fixed-size point splats, bypasses covariance projection entirely.
  if (uFixedSize > 0.0) {
    vColor = vec4(rgb, opacity);
    vPosition = position.xy;
    vec2 corner = position.xy * uFixedSize;
    vec2 ndcOffset = 2.0 * corner / uViewport;
    gl_Position = pos2d + vec4(ndcOffset * pos2d.w, 0.0, 0.0);
    return;
  }

  // 3D covariance: Sigma = R S S^T R^T, built as (R S)(R S)^T.
  vec3 s = exp(logScale);
  mat3 R = quatToMat3(rot);
  mat3 RS = R * mat3(s.x, 0.0, 0.0, 0.0, s.y, 0.0, 0.0, 0.0, s.z);
  mat3 cov3d = RS * transpose(RS);

  // Jacobian of the perspective projection at the splat center (pixels).
  float fx = uFocal.x, fy = uFocal.y;
  float z = cam.z;
  mat3 J = mat3(
    fx / z, 0.0, 0.0,
    0.0, fy / z, 0.0,
    -fx * cam.x / (z * z), -fy * cam.y / (z * z), 0.0
  );
  mat3 W = mat3(modelViewMatrix);
  mat3 M = J * W;
  mat3 cov = M * cov3d * transpose(M);

  // Low-pass filter: every splat covers at least ~0.3 px (anti-aliasing).
  float a = cov[0][0] + 0.3;
  float b = cov[0][1];
  float c = cov[1][1] + 0.3;

  float mid = 0.5 * (a + c);
  float radius = length(vec2(0.5 * (a - c), b));
  float lambda1 = mid + radius;
  float lambda2 = mid - radius;
  if (lambda2 < 0.0) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vColor = vec4(0.0);
    vPosition = vec2(0.0);
    return;
  }
  vec2 diag = radius > 1e-6 ? vec2(b, lambda1 - a) / radius : vec2(1.0, 0.0);
  // Quad spans +/-3 sigma along each eigen-axis.
  vec2 majorAxis = min(3.0 * sqrt(lambda1), 1024.0) * diag;
  vec2 minorAxis = min(3.0 * sqrt(lambda2), 1024.0) * vec2(diag.y, -diag.x);

  vColor = vec4(rgb, opacity);
  vPosition = position.xy; // quad corner in [-1, 1]

  vec2 corner = position.x * majorAxis + position.y * minorAxis;
  vec2 ndcOffset = 2.0 * corner / uViewport;
  gl_Position = pos2d + vec4(ndcOffset * pos2d.w, 0.0, 0.0);
}
`;

export const fragmentShader = /* glsl */ `
in vec4 vColor;
in vec2 vPosition;

// three.js GLSL3 ShaderMaterials do NOT provide a gl_FragColor shim on the
// fragment side (vertex built-ins are still injected) — declare our own out.
out vec4 fragColor;

void main() {
  // vPosition is in units of 3-sigma quad half-extents, so the gaussian
  // falloff is exp(-0.5 * 3^2 * d^2).
  float power = -4.5 * dot(vPosition, vPosition);
  float alpha = vColor.a * exp(power);
  if (alpha < 0.0039) discard; // ~1/255
  // Premultiplied alpha output (blending: ONE, ONE_MINUS_SRC_ALPHA).
  fragColor = vec4(vColor.rgb * alpha, alpha);
}
`;
