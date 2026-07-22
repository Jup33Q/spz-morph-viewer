import type { ViewerState } from '../render/SplatMorphRenderer';

interface Props {
  state: ViewerState;
  modelNames: string[];
  duration: number;
  autoplay: boolean;
  onPrev: () => void;
  onNext: () => void;
  onSelect: (i: number) => void;
  onDuration: (s: number) => void;
  onAutoplay: (on: boolean) => void;
  onFlip: (on: boolean) => void;
}

export function ControlBar(props: Props) {
  const { state, modelNames } = props;
  const display = state.displayIndex >= 0 ? state.displayIndex : 0;

  return (
    <div className="control-bar-wrap">
      <div className={`morph-progress ${state.morphing ? 'active' : ''}`}>
        <div className="morph-progress-fill" style={{ width: `${state.morphProgress * 100}%` }} />
      </div>
      <div className="control-bar glass">
        <button className="nav-btn" onClick={props.onPrev} title="Previous model" disabled={!state.ready}>
          ‹
        </button>

        <div className="model-list">
          {modelNames.map((name, i) => (
            <button
              key={name}
              className={`model-chip ${i === display ? 'active' : ''}`}
              onClick={() => props.onSelect(i)}
              disabled={!state.ready}
            >
              {i + 1}
              <span className="model-name">{name}</span>
            </button>
          ))}
        </div>

        <button className="nav-btn" onClick={props.onNext} title="Next model" disabled={!state.ready}>
          ›
        </button>

        <div className="divider" />

        <label className="slider-label" title="Morph transition duration">
          <span>{props.duration.toFixed(1)}s</span>
          <input
            type="range"
            min={0.5}
            max={5}
            step={0.1}
            value={props.duration}
            onChange={(e) => props.onDuration(parseFloat(e.target.value))}
          />
        </label>

        <div className="divider" />

        <button
          className={`toggle-btn ${props.autoplay ? 'on' : ''}`}
          onClick={() => props.onAutoplay(!props.autoplay)}
          title="Auto-advance every 6 seconds"
        >
          ▶ Auto
        </button>

        <button
          className={`toggle-btn ${state.flip ? 'on' : ''}`}
          onClick={() => props.onFlip(!state.flip)}
          title="Rotate model 180° if it appears upside-down"
        >
          ⇅ Flip
        </button>

        {state.loading && (
          <>
            <div className="divider" />
            <span className="loading-inline">
              <span className="spinner" /> {state.loading}
            </span>
          </>
        )}
      </div>
      <div className="debug-hint">debug: ?debug=nosort|fixedsize|solid (comma-separated) · window.__app</div>
    </div>
  );
}
