import { href, type CutTool } from '../state/router';
import { Card, Icon } from './ui';

const TOOLS: Array<{ tool: CutTool; icon: string; label: string; hint: string }> = [
  { tool: 'trim', icon: '✂', label: 'Trim & split', hint: 'Cut out parts, split into clips, reorder' },
  { tool: 'speed', icon: '⏩', label: 'Speed', hint: 'Slow motion or speed up, 0.25× to 4×' },
  { tool: 'text', icon: 'T', label: 'Text', hint: 'Titles and captions, any font, colour and position' },
  { tool: 'music', icon: '♪', label: 'Music', hint: 'Add a soundtrack with volume and fades' },
  { tool: 'filters', icon: '◐', label: 'Filters', hint: 'B&W, Warm, Cool, Vintage, Vivid, Matte, Drama' },
  { tool: 'adjust', icon: '☀', label: 'Adjust', hint: 'Brightness, contrast, saturation, temperature' },
  { tool: 'frame', icon: '▭', label: 'Crop & format', hint: '9:16, 16:9, 1:1, 4:5 · fit or fill · zoom, mirror' },
  { tool: 'fade', icon: '◑', label: 'Fades & volume', hint: 'Fade in and out, mute or boost the sound' },
];

/** The video editor's tools, one click from a finished job. Exports are rendered on this computer (no credits). */
export function VideoTools({ jobId }: { jobId: string }) {
  return (
    <Card
      id="video-tools"
      title={<span className="row">{Icon.film} Video tools</span>}
      subtitle="Edit this video like in CapCut: trim, speed, text, music, filters and more. Exports render on this computer and cost no credits."
      actions={<a className="btn btn--primary btn--sm" href={href({ name: 'cut', id: jobId })}>Open the editor</a>}
    >
      <div className="video-tools">
        {TOOLS.map((t) => (
          <a key={t.tool} className="video-tool" href={href({ name: 'cut', id: jobId, tool: t.tool })} title={t.hint}>
            <span className="video-tool__icon" aria-hidden>{t.icon}</span>
            <span className="video-tool__label">{t.label}</span>
            <span className="video-tool__hint muted small">{t.hint}</span>
          </a>
        ))}
      </div>
    </Card>
  );
}
