import { useEffect, useRef, useState } from 'react';
import {
  SplatMorphRenderer,
  type DebugFlags,
  type ViewerState,
} from './render/SplatMorphRenderer';
import { ControlBar } from './ui/ControlBar';
import { StatsPanel } from './ui/StatsPanel';

// Debug entry points, e.g. http://localhost:5173/?debug=fixedsize,solid
//   nosort    - bypass the depth-sort worker (identity draw order)
//   fixedsize - force every splat to a fixed 10 px radius (skip covariance)
//   solid     - force rgb=white, opacity=1
function parseDebugFlags(): DebugFlags {
  const raw = new URLSearchParams(window.location.search).get('debug') ?? '';
  const flags = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
  return {
    nosort: flags.has('nosort'),
    fixedsize: flags.has('fixedsize'),
    solid: flags.has('solid'),
  };
}

const MODELS = [
  { name: 'Splat 01', url: 'splats/ComfyUI_00001.spz' },
  { name: 'Splat 02', url: 'splats/ComfyUI_00002.spz' },
  { name: 'Splat 03', url: 'splats/ComfyUI_00003.spz' },
  { name: 'Splat 04', url: 'splats/ComfyUI_00004.spz' },
  { name: 'Splat 05', url: 'splats/ComfyUI_00005.spz' },
  { name: 'Splat 06', url: 'splats/ComfyUI_00006.spz' },
  { name: 'Splat 07', url: 'splats/ComfyUI_00007.spz' },
];

const INITIAL_STATE: ViewerState = {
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

export default function App() {
  const containerRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<SplatMorphRenderer | null>(null);
  const [state, setState] = useState<ViewerState>(INITIAL_STATE);
  const [duration, setDuration] = useState(2);
  const [autoplay, setAutoplay] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const r = new SplatMorphRenderer(MODELS, parseDebugFlags());
    r.onState = setState;
    rendererRef.current = r;
    void r.init(container);
    // dev/debug handle
    (window as unknown as { __app: unknown }).__app = {
      renderer: r,
      get internals() {
        return r.getInternals();
      },
    };
    return () => {
      r.dispose();
      rendererRef.current = null;
    };
  }, []);

  // auto-advance every 6 s
  useEffect(() => {
    if (!autoplay) return;
    const id = window.setInterval(() => {
      const r = rendererRef.current;
      if (r) void r.requestModel(r.nextIndex());
    }, 6000);
    return () => window.clearInterval(id);
  }, [autoplay]);

  return (
    <div className="app">
      <div ref={containerRef} className="viewport" />

      {!state.ready && !state.error && (
        <div className="overlay">
          <div className="spinner large" />
          <div className="overlay-text">Loading {state.loading ?? MODELS[0].name}…</div>
        </div>
      )}
      {state.error && (
        <div className="overlay">
          <div className="overlay-text error">Failed to load: {state.error}</div>
        </div>
      )}

      <StatsPanel state={state} />
      <ControlBar
        state={state}
        modelNames={MODELS.map((m) => m.name)}
        duration={duration}
        autoplay={autoplay}
        onPrev={() => {
          const r = rendererRef.current;
          if (r) void r.requestModel(r.prevIndex());
        }}
        onNext={() => {
          const r = rendererRef.current;
          if (r) void r.requestModel(r.nextIndex());
        }}
        onSelect={(i) => void rendererRef.current?.requestModel(i)}
        onDuration={(s) => {
          setDuration(s);
          rendererRef.current?.setDuration(s);
        }}
        onAutoplay={setAutoplay}
        onFlip={(on) => rendererRef.current?.setFlip(on)}
      />
    </div>
  );
}
