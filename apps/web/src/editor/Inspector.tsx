import type { CutClip, CutMusic, CutText } from '@vmc/core';
import { Segmented } from '../components/ui';
import { CUT_FILTERS, CUT_FILTER_LABELS, FONTS, clipDuration, formatTime, svgMatrix, type MediaInfo, type Project } from './model';

type Change = (next: Project, merge?: string) => void;

function Slider({ label, value, min, max, step, format, onChange, onReset }: { label: string; value: number; min: number; max: number; step: number; format: (v: number) => string; onChange: (v: number) => void; onReset?: () => void }) {
  return (
    <label className="ins__slider">
      <span className="ins__row">
        <span>{label}</span>
        <span className="muted small" onDoubleClick={onReset} title={onReset ? 'Double-click to reset' : undefined}>
          {format(value)}
        </span>
      </span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} onDoubleClick={onReset} />
    </label>
  );
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
const signed = (v: number) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}`;
const secs = (v: number) => `${v.toFixed(1)} s`;

export function ProjectInspector({ project, onChange }: { project: Project; onChange: Change }) {
  return (
    <div className="ins">
      <h4>Project</h4>
      <span className="ins__label">Frame</span>
      <Segmented
        value={project.aspect}
        options={[
          { value: 'source', label: 'Original' },
          { value: '9:16', label: '9:16' },
          { value: '16:9', label: '16:9' },
          { value: '1:1', label: '1:1' },
          { value: '4:5', label: '4:5' },
        ]}
        onChange={(aspect) => onChange({ ...project, aspect })}
      />
      <span className="ins__label">Framing</span>
      <Segmented
        value={project.fit}
        options={[
          { value: 'fit', label: 'Fit', hint: 'Whole picture, bars where the shape differs' },
          { value: 'fill', label: 'Fill', hint: 'Fill the frame, cropping the edges' },
        ]}
        onChange={(fit) => onChange({ ...project, fit })}
      />
      {project.fit === 'fit' && (
        <label className="ins__row ins__color">
          <span>Bar colour</span>
          <input type="color" value={project.background} onChange={(e) => onChange({ ...project, background: e.target.value }, 'bg')} />
        </label>
      )}
      <span className="ins__label">Export quality</span>
      <Segmented value={project.resolution} options={[{ value: '720p', label: '720p' }, { value: '1080p', label: '1080p' }]} onChange={(resolution) => onChange({ ...project, resolution })} />
      <p className="muted small">Select a clip, text or the music on the timeline to change it.</p>
    </div>
  );
}

export function ClipInspector({
  clip,
  info,
  project,
  onChange,
  actions,
}: {
  clip: CutClip;
  info?: MediaInfo;
  project: Project;
  onChange: Change;
  actions: { split: () => void; duplicate: () => void; remove: () => void; lookToAll: () => void };
}) {
  const set = (patch: Partial<CutClip>, merge?: string) => onChange({ ...project, clips: project.clips.map((c) => (c.id === clip.id ? { ...c, ...patch } : c)) }, merge && `${merge}:${clip.id}`);
  const adjust = (key: keyof CutClip['adjust'], v: number) => set({ adjust: { ...clip.adjust, [key]: v } }, `adj-${key}`);
  const dur = clipDuration(clip);
  return (
    <div className="ins">
      <h4 className="ellipsis" title={info?.name}>{info?.name ?? 'Clip'}</h4>
      <p className="muted small">
        {formatTime(clip.in, true)}–{formatTime(clip.out, true)} of the source · {secs(dur)} on the timeline
      </p>
      <div className="ins__actions">
        <button className="btn btn--sm" onClick={actions.split} title="Split at the playhead (S)">Split</button>
        <button className="btn btn--sm" onClick={actions.duplicate} title="Duplicate (⌘D)">Duplicate</button>
        <button className="btn btn--sm btn--danger" onClick={actions.remove} title="Delete (⌫)">Delete</button>
      </div>

      <h5>Speed</h5>
      <div className="ins__chips">
        {[0.5, 1, 1.5, 2, 3].map((v) => (
          <button key={v} className={`chip ${clip.speed === v ? 'is-on' : ''}`} onClick={() => set({ speed: v })}>{v}×</button>
        ))}
      </div>
      <Slider label="Custom" value={clip.speed} min={0.25} max={4} step={0.05} format={(v) => `${v.toFixed(2)}×`} onChange={(v) => set({ speed: v }, 'speed')} onReset={() => set({ speed: 1 })} />

      <h5>Sound</h5>
      <Slider label="Volume" value={clip.volume} min={0} max={2} step={0.05} format={(v) => (v === 0 ? 'Muted' : pct(v))} onChange={(v) => set({ volume: v }, 'vol')} onReset={() => set({ volume: 1 })} />
      {clip.volume > 1 && <p className="muted small">Above 100% is louder in the export; the preview plays at most 100%.</p>}

      <h5>Fade</h5>
      <Slider label="Fade in" value={clip.fadeIn} min={0} max={Math.min(5, dur)} step={0.1} format={secs} onChange={(v) => set({ fadeIn: v }, 'fi')} onReset={() => set({ fadeIn: 0 })} />
      <Slider label="Fade out" value={clip.fadeOut} min={0} max={Math.min(5, dur)} step={0.1} format={secs} onChange={(v) => set({ fadeOut: v }, 'fo')} onReset={() => set({ fadeOut: 0 })} />

      <h5>Frame</h5>
      <Slider label="Zoom" value={clip.zoom} min={1} max={3} step={0.05} format={(v) => `${v.toFixed(2)}×`} onChange={(v) => set({ zoom: v }, 'zoom')} onReset={() => set({ zoom: 1 })} />
      <div className="ins__chips">
        <button className={`chip ${clip.flipH ? 'is-on' : ''}`} onClick={() => set({ flipH: !clip.flipH })}>⇋ Mirror</button>
        <button className={`chip ${clip.flipV ? 'is-on' : ''}`} onClick={() => set({ flipV: !clip.flipV })}>⇵ Flip</button>
      </div>

      <h5>Filters</h5>
      <div className="ins__filters">
        {CUT_FILTERS.map((f) => (
          <button key={f} className={`filter-swatch ${clip.filter === f ? 'is-on' : ''}`} onClick={() => set({ filter: f })}>
            <span className="filter-swatch__img" style={{ backgroundImage: info?.thumb ? `url(${info.thumb})` : undefined, filter: `url(#swatch-${f})` }} />
            <span className="small">{CUT_FILTER_LABELS[f]}</span>
          </button>
        ))}
        <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden>
          {CUT_FILTERS.map((f) => (
            <filter key={f} id={`swatch-${f}`} colorInterpolationFilters="sRGB">
              <feColorMatrix type="matrix" values={svgMatrix({ adjust: clip.adjust, filter: f })} />
            </filter>
          ))}
        </svg>
      </div>

      <h5>Adjust</h5>
      <Slider label="Brightness" value={clip.adjust.brightness} min={-1} max={1} step={0.02} format={signed} onChange={(v) => adjust('brightness', v)} onReset={() => adjust('brightness', 0)} />
      <Slider label="Contrast" value={clip.adjust.contrast} min={-1} max={1} step={0.02} format={signed} onChange={(v) => adjust('contrast', v)} onReset={() => adjust('contrast', 0)} />
      <Slider label="Saturation" value={clip.adjust.saturation} min={-1} max={1} step={0.02} format={signed} onChange={(v) => adjust('saturation', v)} onReset={() => adjust('saturation', 0)} />
      <Slider label="Temperature" value={clip.adjust.temperature} min={-1} max={1} step={0.02} format={signed} onChange={(v) => adjust('temperature', v)} onReset={() => adjust('temperature', 0)} />
      <div className="ins__actions">
        <button className="btn btn--sm btn--ghost" onClick={() => set({ adjust: { brightness: 0, contrast: 0, saturation: 0, temperature: 0 }, filter: 'none' })}>Reset look</button>
        {project.clips.length > 1 && (
          <button className="btn btn--sm btn--ghost" onClick={actions.lookToAll} title="Use this filter and these adjustments on every clip">
            Apply look to all clips
          </button>
        )}
      </div>
    </div>
  );
}

export function TextInspector({ text, project, total, onChange, onRemove }: { text: CutText; project: Project; total: number; onChange: Change; onRemove: () => void }) {
  const set = (patch: Partial<CutText>, merge?: string) => onChange({ ...project, texts: project.texts.map((t) => (t.id === text.id ? { ...t, ...patch } : t)) }, merge && `${merge}:${text.id}`);
  return (
    <div className="ins">
      <h4>Text</h4>
      <textarea rows={3} value={text.text} maxLength={500} onChange={(e) => set({ text: e.target.value || ' ' }, 'txt')} autoFocus />
      <span className="ins__label">Font</span>
      <div className="ins__chips">
        {(Object.keys(FONTS) as Array<CutText['font']>).map((f) => (
          <button key={f} className={`chip ${text.font === f ? 'is-on' : ''}`} style={{ fontFamily: FONTS[f].css }} onClick={() => set({ font: f })}>
            {FONTS[f].label}
          </button>
        ))}
        <button className={`chip ${text.bold ? 'is-on' : ''}`} onClick={() => set({ bold: !text.bold })}><b>B</b></button>
      </div>
      <Slider label="Size" value={text.size} min={0.02} max={0.2} step={0.005} format={(v) => `${Math.round(v * 1000) / 10}%`} onChange={(v) => set({ size: v }, 'size')} />
      <label className="ins__row ins__color">
        <span>Colour</span>
        <input type="color" value={text.color} onChange={(e) => set({ color: e.target.value }, 'color')} />
      </label>
      <label className="ins__row ins__color">
        <span>
          <input type="checkbox" checked={text.background !== null} onChange={(e) => set({ background: e.target.checked ? '#000000' : null })} /> Box behind
        </span>
        {text.background !== null && <input type="color" value={text.background} onChange={(e) => set({ background: e.target.value }, 'bgc')} />}
      </label>
      <span className="ins__label">Position</span>
      <div className="ins__chips">
        {[
          ['Top', 0.12],
          ['Middle', 0.5],
          ['Bottom', 0.84],
        ].map(([label, y]) => (
          <button key={label} className="chip" onClick={() => set({ y: y as number, x: 0.5 })}>{label}</button>
        ))}
      </div>
      <p className="muted small">Or drag the text on the preview.</p>
      <span className="ins__label">Shown</span>
      <div className="ins__row">
        <input type="number" step={0.1} min={0} max={total} value={Number(text.start.toFixed(2))} onChange={(e) => set({ start: Math.min(Number(e.target.value), text.end - 0.2) })} />
        <span className="muted">to</span>
        <input type="number" step={0.1} min={0} value={Number(text.end.toFixed(2))} onChange={(e) => set({ end: Math.max(Number(e.target.value), text.start + 0.2) })} />
        <span className="muted small">s</span>
      </div>
      <div className="ins__actions">
        <button className="btn btn--sm btn--danger" onClick={onRemove}>Delete text</button>
      </div>
    </div>
  );
}

export function MusicInspector({ music, info, project, onChange }: { music: CutMusic; info?: MediaInfo; project: Project; onChange: Change }) {
  const set = (patch: Partial<CutMusic>, merge?: string) => onChange({ ...project, music: { ...music, ...patch } }, merge && `music-${merge}`);
  return (
    <div className="ins">
      <h4 className="ellipsis" title={music.name}>♪ {music.name}</h4>
      {info?.duration ? <p className="muted small">{formatTime(info.duration)} long · starts at {formatTime(music.start, true)} on the timeline</p> : null}
      <Slider label="Volume" value={music.volume} min={0} max={2} step={0.05} format={pct} onChange={(v) => set({ volume: v }, 'vol')} onReset={() => set({ volume: 0.8 })} />
      <Slider label="Fade in" value={music.fadeIn} min={0} max={10} step={0.1} format={secs} onChange={(v) => set({ fadeIn: v }, 'fi')} />
      <Slider label="Fade out" value={music.fadeOut} min={0} max={10} step={0.1} format={secs} onChange={(v) => set({ fadeOut: v }, 'fo')} />
      <Slider label="Skip the first" value={music.offset} min={0} max={Math.max(1, (info?.duration ?? 60) - 1)} step={0.1} format={secs} onChange={(v) => set({ offset: v }, 'off')} />
      <p className="muted small">Drag the music on the timeline to move where it starts. The clips’ own sound plays under it; lower a clip’s volume to hear only the music.</p>
      <div className="ins__actions">
        <button className="btn btn--sm btn--danger" onClick={() => onChange({ ...project, music: null })}>Remove music</button>
      </div>
    </div>
  );
}
