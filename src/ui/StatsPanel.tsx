import type { ViewerState } from '../render/SplatMorphRenderer';

export function StatsPanel({ state }: { state: ViewerState }) {
  const countText =
    state.morphing && state.countA !== state.countB
      ? `${state.countA.toLocaleString()} → ${state.countB.toLocaleString()}`
      : state.countA.toLocaleString();
  return (
    <div className="stats glass">
      <div className="stat">
        <span className="stat-label">Gaussians</span>
        <span className="stat-value">{state.ready ? countText : '—'}</span>
      </div>
      <div className="stat">
        <span className="stat-label">FPS</span>
        <span className="stat-value">{state.fps}</span>
      </div>
    </div>
  );
}
