import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { decodeSpz, type GaussianData } from '../spz/decoder';
import { fragmentShader, vertexShader } from './shaders';

export interface ModelEntry {
  name: string;
  url: string;
}

export interface DebugFlags {
  /** bypass the sort worker, draw instances in storage order */
  nosort: boolean;
  /** force every splat to a fixed 10 px radius, skip covariance */
  fixedsize: boolean;
  /** force rgb=white, opacity=1 */
  solid: boolean;
}

export const NO_DEBUG: DebugFlags = { nosort: false, fixedsize: false, solid: false };

export interface ViewerState {
  ready: boolean;
  loading: string | null; // label of the model currently being loaded
  currentIndex: number; // settled model
  displayIndex: number; // model being shown / morphed towards
  morphing: boolean;
  morphProgress: number; // 0..1 raw animation progress
  countA: number;
  countB: number;
  fps: number;
  flip: boolean;
  error: string | null;
}

const TEX_WIDTH = 2048;

interface Slot {
  data: GaussianData;
  count: number;
  textures: THREE.DataTexture[];
  texPos: THREE.DataTexture;
  texScl: THREE.DataTexture;
  texRot: THREE.DataTexture;
  texCol: THREE.DataTexture;
}

function makeDataTexture(data: Float32Array, width: number, height: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

export class SplatMorphRenderer {
  onState: ((s: ViewerState) => void) | null = null;

  private models: ModelEntry[];
  private renderer!: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera!: THREE.PerspectiveCamera;
  private controls!: OrbitControls;
  private group = new THREE.Group();
  private mesh!: THREE.Mesh;
  private geometry!: THREE.InstancedBufferGeometry;
  private material!: THREE.ShaderMaterial;
  private orderAttr: THREE.InstancedBufferAttribute | null = null;
  private uniforms!: Record<string, THREE.IUniform>;
  private worker: Worker;
  private workerBusy = false;
  private sortDirty = false;
  private lastSortRow: [number, number, number, number] = [NaN, NaN, NaN, NaN];

  private slotA: Slot | null = null;
  private slotB: Slot | null = null;
  private instanceCount = 0;

  private decoded = new Map<number, GaussianData>();
  private rawBytes = new Map<number, ArrayBuffer>();

  private currentIndex = -1;
  private targetIndex = -1;
  private morphElapsed = 0;
  private morphDuration = 2; // seconds
  private morphing = false;
  private starting = false;
  private pendingRequest: number | null = null;

  private disposed = false;
  private rafId = 0;
  private lastTime = 0;
  private fpsFrames = 0;
  private fpsWindowStart = 0;
  private resizeObserver: ResizeObserver | null = null;

  private tmpV2 = new THREE.Vector2();
  private tmpMv = new THREE.Matrix4();

  private state: ViewerState = {
    ready: false,
    loading: null,
    currentIndex: -1,
    displayIndex: -1,
    morphing: false,
    morphProgress: 0,
    countA: 0,
    countB: 0,
    fps: 0,
    flip: false,
    error: null,
  };

  private debug: DebugFlags;

  constructor(models: ModelEntry[], debug: DebugFlags = NO_DEBUG) {
    this.models = models;
    this.debug = debug;
    this.worker = new Worker(new URL('./sortWorker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent<{ type: string; order: Uint32Array }>) => {
      if (e.data.type !== 'sorted') return;
      this.workerBusy = false;
      const order = e.data.order;
      if (!this.disposed && order.length === this.instanceCount && this.orderAttr) {
        (this.orderAttr.array as Float32Array).set(order);
        this.orderAttr.needsUpdate = true;
      }
      if (this.sortDirty) {
        this.sortDirty = false;
        this.requestSort();
      }
    };
  }

  async init(container: HTMLElement): Promise<void> {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.setClearColor(0x0b0e14, 1);
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(
      50,
      container.clientWidth / Math.max(1, container.clientHeight),
      0.001,
      1000,
    );
    this.camera.position.set(0, 0, 2);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;

    this.scene.add(this.group);

    // --- geometry: one billboard quad, instanced per gaussian ---
    this.geometry = new THREE.InstancedBufferGeometry();
    const quad = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]);
    this.geometry.setAttribute('position', new THREE.BufferAttribute(quad, 3));
    this.geometry.setIndex([0, 1, 2, 0, 2, 3]);
    this.geometry.instanceCount = 0;

    this.uniforms = {
      uPosA: { value: null }, uPosB: { value: null },
      uSclA: { value: null }, uSclB: { value: null },
      uRotA: { value: null }, uRotB: { value: null },
      uColA: { value: null }, uColB: { value: null },
      uMorphT: { value: 0 },
      uCountA: { value: 1 }, uCountB: { value: 1 },
      uTexWidthA: { value: TEX_WIDTH }, uTexWidthB: { value: TEX_WIDTH },
      uFocal: { value: new THREE.Vector2(1, 1) },
      uViewport: { value: new THREE.Vector2(1, 1) },
      uFixedSize: { value: this.debug.fixedsize ? 10 : 0 },
      uSolid: { value: this.debug.solid ? 1 : 0 },
    };

    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader,
      uniforms: this.uniforms,
      // DoubleSide is required: the eigen-axis basis (major, minor) has a
      // negative determinant, which flips triangle winding; with FrontSide
      // face culling every splat quad is discarded (black screen).
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor, // premultiplied alpha
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.frustumCulled = false;
    this.group.add(this.mesh);

    this.resizeObserver = new ResizeObserver(() => {
      const w = container.clientWidth;
      const h = Math.max(1, container.clientHeight);
      this.renderer.setSize(w, h);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    });
    this.resizeObserver.observe(container);

    this.lastTime = performance.now();
    this.fpsWindowStart = this.lastTime;
    this.rafId = requestAnimationFrame(this.tick);

    // --- load the first model ---
    try {
      const g = await this.ensureDecoded(0, false);
      if (this.disposed) return;
      this.slotA = this.buildSlot(g);
      this.bindSlot('A', this.slotA);
      this.bindSlot('B', this.slotA); // until a morph starts, both slots are model 0
      this.uniforms.uCountA.value = g.count;
      this.uniforms.uCountB.value = g.count;
      this.setInstanceCount(g.count);
      this.updateRenderUniforms();
      this.worker.postMessage({
        type: 'setPair',
        posA: g.positions,
        posB: g.positions,
        nA: g.count,
        nB: g.count,
        n: g.count,
      });
      this.frameCamera(g);
      this.currentIndex = 0;
      this.state.ready = true;
      this.state.currentIndex = 0;
      this.state.displayIndex = 0;
      this.state.countA = g.count;
      this.state.countB = g.count;
      this.emit();
      this.prefetch(1);
    } catch (err) {
      this.state.error = err instanceof Error ? err.message : String(err);
      this.emit();
    }
  }

  // ------------------------------------------------------------- public API

  /** Request a smooth morph to model i (wraps around). */
  async requestModel(i: number): Promise<void> {
    const len = this.models.length;
    i = ((i % len) + len) % len;
    if (!this.state.ready) return;
    if (this.starting) {
      this.pendingRequest = i;
      return;
    }
    if (this.morphing) this.commitMorph(); // jump to current target, then continue
    if (i === this.currentIndex) return;

    this.starting = true;
    try {
      const g = await this.ensureDecoded(i, false);
      if (this.disposed) return;
      this.slotB = this.buildSlot(g);
      this.bindSlot('B', this.slotB);
      const n = Math.max(this.slotA!.count, this.slotB.count);
      this.setInstanceCount(n);
      this.uniforms.uCountA.value = this.slotA!.count;
      this.uniforms.uCountB.value = this.slotB.count;
      this.worker.postMessage({
        type: 'setPair',
        posA: this.slotA!.data.positions,
        posB: g.positions,
        nA: this.slotA!.count,
        nB: g.count,
        n,
      });
      this.morphing = true;
      this.morphElapsed = 0;
      this.uniforms.uMorphT.value = 0;
      this.targetIndex = i;
      this.state.morphing = true;
      this.state.morphProgress = 0;
      this.state.displayIndex = i;
      this.state.countB = g.count;
      this.emit();
    } catch (err) {
      this.state.error = err instanceof Error ? err.message : String(err);
      this.emit();
    } finally {
      this.starting = false;
    }
    if (this.pendingRequest !== null) {
      const p = this.pendingRequest;
      this.pendingRequest = null;
      void this.requestModel(p);
    }
  }

  nextIndex(): number {
    const base = this.morphing ? this.targetIndex : this.currentIndex;
    return (base + 1) % this.models.length;
  }

  prevIndex(): number {
    const base = this.morphing ? this.targetIndex : this.currentIndex;
    return (base - 1 + this.models.length) % this.models.length;
  }

  setDuration(seconds: number): void {
    this.morphDuration = Math.min(5, Math.max(0.5, seconds));
  }

  /** Exposed on window.__app for debugging. */
  getInternals() {
    return {
      scene: this.scene,
      camera: this.camera,
      controls: this.controls,
      gl: this.renderer,
      mesh: this.mesh,
      uniforms: this.uniforms,
      workerBusy: this.workerBusy,
      instanceCount: this.instanceCount,
    };
  }

  setFlip(on: boolean): void {
    this.group.rotation.x = on ? Math.PI : 0;
    this.state.flip = on;
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver?.disconnect();
    this.worker.terminate();
    this.controls?.dispose();
    for (const slot of [this.slotA, this.slotB]) {
      slot?.textures.forEach((t) => t.dispose());
    }
    this.geometry?.dispose();
    this.material?.dispose();
    this.renderer?.dispose();
    this.renderer?.domElement.remove();
  }

  // --------------------------------------------------------------- internal

  private emit(): void {
    this.onState?.({ ...this.state });
  }

  private async ensureDecoded(i: number, background: boolean): Promise<GaussianData> {
    const hit = this.decoded.get(i);
    if (hit) return hit;
    const entry = this.models[i];
    if (!background) {
      this.state.loading = entry.name;
      this.emit();
    }
    try {
      let ab = this.rawBytes.get(i);
      if (!ab) {
        const res = await fetch(entry.url);
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${entry.url}`);
        ab = await res.arrayBuffer();
        this.rawBytes.set(i, ab); // keep compressed bytes (~11 MB) for re-decodes
      }
      const g = await decodeSpz(ab);
      this.decoded.set(i, g);
      // Keep at most current + target decoded; the rest stays as raw bytes.
      for (const k of [...this.decoded.keys()]) {
        if (k !== this.currentIndex && k !== i && k !== this.targetIndex) {
          this.decoded.delete(k);
        }
      }
      return g;
    } finally {
      if (!background) {
        this.state.loading = null;
        this.emit();
      }
    }
  }

  private prefetch(i: number): void {
    if (this.disposed || this.decoded.has(i)) return;
    this.ensureDecoded(i, true).catch(() => {
      /* prefetch is best-effort */
    });
  }

  private packTex(g: GaussianData, fill: (out: Float32Array, i: number) => void): THREE.DataTexture {
    const w = TEX_WIDTH;
    const h = Math.ceil(g.count / w);
    const data = new Float32Array(w * h * 4);
    for (let i = 0; i < g.count; i++) fill(data, i);
    return makeDataTexture(data, w, h);
  }

  private buildSlot(g: GaussianData): Slot {
    const texPos = this.packTex(g, (out, i) => {
      out[i * 4] = g.positions[i * 3];
      out[i * 4 + 1] = g.positions[i * 3 + 1];
      out[i * 4 + 2] = g.positions[i * 3 + 2];
      out[i * 4 + 3] = g.opacities[i];
    });
    const texScl = this.packTex(g, (out, i) => {
      out[i * 4] = g.scales[i * 3];
      out[i * 4 + 1] = g.scales[i * 3 + 1];
      out[i * 4 + 2] = g.scales[i * 3 + 2];
    });
    const texRot = this.packTex(g, (out, i) => {
      out[i * 4] = g.rotations[i * 4];
      out[i * 4 + 1] = g.rotations[i * 4 + 1];
      out[i * 4 + 2] = g.rotations[i * 4 + 2];
      out[i * 4 + 3] = g.rotations[i * 4 + 3];
    });
    const texCol = this.packTex(g, (out, i) => {
      out[i * 4] = g.colors[i * 3];
      out[i * 4 + 1] = g.colors[i * 3 + 1];
      out[i * 4 + 2] = g.colors[i * 3 + 2];
      out[i * 4 + 3] = 1;
    });
    return {
      data: g,
      count: g.count,
      textures: [texPos, texScl, texRot, texCol],
      texPos,
      texScl,
      texRot,
      texCol,
    };
  }

  private bindSlot(which: 'A' | 'B', slot: Slot): void {
    this.uniforms[`uPos${which}`].value = slot.texPos;
    this.uniforms[`uScl${which}`].value = slot.texScl;
    this.uniforms[`uRot${which}`].value = slot.texRot;
    this.uniforms[`uCol${which}`].value = slot.texCol;
  }

  private setInstanceCount(n: number): void {
    this.instanceCount = n;
    this.geometry.instanceCount = n;
    if (!this.orderAttr || (this.orderAttr.array as Float32Array).length < n) {
      const arr = new Float32Array(n);
      for (let i = 0; i < n; i++) arr[i] = i; // identity until first sort
      this.orderAttr = new THREE.InstancedBufferAttribute(arr, 1);
      this.orderAttr.setUsage(THREE.DynamicDrawUsage);
      this.geometry.setAttribute('aOrder', this.orderAttr);
    }
  }

  private frameCamera(g: GaussianData): void {
    const center = new THREE.Vector3(
      (g.bboxMin[0] + g.bboxMax[0]) / 2,
      (g.bboxMin[1] + g.bboxMax[1]) / 2,
      (g.bboxMin[2] + g.bboxMax[2]) / 2,
    );
    const extent = Math.max(
      g.bboxMax[0] - g.bboxMin[0],
      g.bboxMax[1] - g.bboxMin[1],
      g.bboxMax[2] - g.bboxMin[2],
    );
    const radius = Math.max(extent / 2, 1e-3);
    const dist = radius * 2.4;
    const dir = new THREE.Vector3(0.35, 0.25, 1).normalize();
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.camera.near = radius / 100;
    this.camera.far = radius * 100;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(center);
    this.controls.update();
  }

  private commitMorph(): void {
    if (!this.morphing || !this.slotB) return;
    const old = this.slotA;
    this.slotA = this.slotB;
    this.slotB = null;
    old?.textures.forEach((t) => t.dispose());
    this.bindSlot('A', this.slotA);
    this.bindSlot('B', this.slotA);
    this.uniforms.uMorphT.value = 0;
    this.uniforms.uCountA.value = this.slotA.count;
    this.uniforms.uCountB.value = this.slotA.count;
    this.morphing = false;
    this.currentIndex = this.targetIndex;
    this.targetIndex = -1;
    this.state.morphing = false;
    this.state.morphProgress = 0;
    this.state.currentIndex = this.currentIndex;
    this.state.countA = this.slotA.count;
    this.state.countB = this.slotA.count;
    this.worker.postMessage({ type: 'commit' });
    this.emit();
    this.prefetch((this.currentIndex + 1) % this.models.length);
    this.requestSort();
  }

  private requestSort(): void {
    if (this.debug.nosort) return; // debug: keep identity order
    if (this.workerBusy || this.instanceCount === 0) {
      this.sortDirty = true;
      return;
    }
    this.workerBusy = true;
    const mv = this.tmpMv.multiplyMatrices(this.camera.matrixWorldInverse, this.mesh.matrixWorld);
    const e = mv.elements;
    this.lastSortRow = [e[2], e[6], e[10], e[14]];
    this.worker.postMessage({
      type: 'sort',
      row: this.lastSortRow,
      t: this.uniforms.uMorphT.value as number,
    });
  }

  /** uViewport / uFocal from the current drawing buffer + projection matrix. */
  private updateRenderUniforms(): void {
    const size = this.renderer.getDrawingBufferSize(this.tmpV2);
    this.uniforms.uViewport.value.copy(size);
    const pe = this.camera.projectionMatrix.elements;
    this.uniforms.uFocal.value.set((pe[0] * size.width) / 2, (pe[5] * size.height) / 2);
  }

  private tick = (now: number): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.tick);
    const dt = Math.min(0.1, Math.max(0, (now - this.lastTime) / 1000));
    this.lastTime = now;

    this.controls.update();

    // morph animation: smoothstep ease-in-out driven by wall clock
    if (this.morphing) {
      this.morphElapsed += dt;
      const raw = Math.min(1, this.morphElapsed / this.morphDuration);
      const t = raw * raw * (3 - 2 * raw);
      this.uniforms.uMorphT.value = t;
      this.state.morphProgress = raw;
      if (raw >= 1) this.commitMorph();
      else if ((this.fpsFrames & 3) === 0) this.emit(); // progress bar updates
    }

    // viewport / focal uniforms
    this.updateRenderUniforms();

    this.renderer.render(this.scene, this.camera);

    // re-sort when the camera moved (or every frame while morphing)
    const mv = this.tmpMv.multiplyMatrices(this.camera.matrixWorldInverse, this.mesh.matrixWorld);
    const e = mv.elements;
    const dr =
      Math.abs(e[2] - this.lastSortRow[0]) +
      Math.abs(e[6] - this.lastSortRow[1]) +
      Math.abs(e[10] - this.lastSortRow[2]) +
      Math.abs(e[14] - this.lastSortRow[3]);
    if (dr > 1e-4 || this.morphing) this.requestSort();

    // fps
    this.fpsFrames++;
    if (now - this.fpsWindowStart >= 500) {
      this.state.fps = Math.round((this.fpsFrames * 1000) / (now - this.fpsWindowStart));
      this.fpsFrames = 0;
      this.fpsWindowStart = now;
      this.emit();
    }
  };
}
