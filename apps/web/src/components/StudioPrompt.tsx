import { useEffect, useRef, useState } from 'react';
import type { PromptPreviewStep, ReplaceTarget } from '@vmc/core';
import { api, type CreateJobForm } from '../api/ApiClient';
import { useAppStore } from '../state/AppStore';
import { GptWriter } from './GptWriter';
import { Card } from './ui';

/** Mirrors MotionPrompt.maxUserLength in core: Kling's limit minus the replacement goal the engine adds. */
export const STUDIO_PROMPT_MAX = 1900;

/**
 * Phrases that help the replacement, grouped by what they steer. The engine
 * already tells Kling to swap the performer for the character and keep every
 * move; these refine how the character looks and blends in.
 */
const IDEAS: Array<{ group: string; items: string[] }> = [
  { group: 'Character', items: ['the same face and hairstyle in every frame', 'wearing a fitted black hoodie and dark jeans', 'natural skin texture'] },
  { group: 'Blend in', items: ['lit to match the scene', 'feet planted on the ground with natural shadows', 'the same size as the original performer'] },
  { group: 'Motion', items: ['hands and fingers natural and clearly defined', 'smooth motion without flicker', 'expressions follow the performer exactly'] },
  { group: 'Look', items: ['photorealistic', 'cinematic film look', 'soft natural daylight'] },
];

const MOTION_WORDS = /\b(danc(e|es|ing)|run(s|ning)?|jump(s|ing)?|walk(s|ing)?|wav(e|es|ing)|spin(s|ning)?|turn(s|ing)? around|sit(s|ting)? down|different (pose|move|moves|motion|dance)|change (the |his |her |their )?(pose|motion|movement|moves))\b/i;
const SCENE_WORDS = /\b(background|scene|location|street|beach|room|forest|city|studio|sky|indoors|outdoors)\b/i;
const OTHER_PEOPLE = /\b(other|second|another|both|all the) (person|people|dancers?|men|women)\b/i;

/** Things in the prompt that work against the goal (the character takes over the performer's motion). */
export function promptAdvice(prompt: string, pickOne: boolean, background: CreateJobForm['background']): string[] {
  const advice: string[] = [];
  if (MOTION_WORDS.test(prompt)) advice.push('The movement comes from your video, so the prompt can’t change it. Describe how the character looks and fits into the scene instead.');
  if (!pickOne && background === 'character' && SCENE_WORDS.test(prompt)) advice.push('The background comes from the character photo here. To shape the scene, set Background to “From video” or “3D location”.');
  if (!pickOne && OTHER_PEOPLE.test(prompt)) advice.push('Motion transfer follows one performer. To swap one person among several, choose “One person I pick” in the video column.');
  if (prompt.length > 1200) advice.push('Long prompts are followed less reliably; keep the few details that matter most.');
  return advice;
}

/** The third input of a new video: the prompt, built around the replacement. */
export function StudioPrompt({
  prompt,
  onChange,
  pickOne,
  background,
  locationId,
  target,
  onSubmit,
}: {
  prompt: string;
  onChange: (next: string | ((current: string) => string)) => void;
  pickOne: boolean;
  background: CreateJobForm['background'];
  locationId?: string;
  target?: ReplaceTarget;
  onSubmit: () => void;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const [showSent, setShowSent] = useState(false);
  const [preview, setPreview] = useState<PromptPreviewStep[]>();
  const advice = promptAdvice(prompt, pickOne, background);
  const locationName = useAppStore((s) => (background === 'location' && locationId ? s.locations.find((l) => l.id === locationId)?.name : undefined));

  // The exact prompts the engine will send, refreshed while the panel is open.
  useEffect(() => {
    if (!showSent) return;
    const timer = setTimeout(() => {
      void api
        .previewPrompts({ prompt, background, replaceOne: pickOne, target, locationId: background === 'location' ? locationId : undefined })
        .then(setPreview)
        .catch(() => setPreview(undefined));
    }, 350);
    return () => clearTimeout(timer);
  }, [showSent, prompt, background, pickOne, target, locationId]);

  const add = (item: string) => {
    onChange((p) => {
      const base = p.trim().replace(/[,.;]\s*$/, '');
      return (base ? `${base}, ${item}` : item.charAt(0).toUpperCase() + item.slice(1)).slice(0, STUDIO_PROMPT_MAX);
    });
    area.current?.focus();
  };

  return (
    <Card
      step={3}
      id="step-3"
      title="Prompt"
      subtitle={pickOne ? 'How the new person should look and blend in. The swap and every move are handled for you.' : 'How your character should look and fit in. Replacing the performer and keeping every move is built in.'}
    >
      <div className="studio-prompt">
        <div className="studio-prompt__goal">
          <span className="badge badge--muted">Always</span>
          <span className="small">{pickOne ? 'Swap the marked person for your character · same moves and timing · everyone else untouched' : 'Your character replaces the performer · same moves, gestures and timing · character keeps their face and body'}</span>
        </div>
        <textarea
          ref={area}
          className="studio-prompt__text"
          value={prompt}
          rows={7}
          maxLength={STUDIO_PROMPT_MAX}
          onChange={(e) => onChange(e.target.value.slice(0, STUDIO_PROMPT_MAX))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              onSubmit();
            }
          }}
          placeholder={pickOne
            ? 'Optional. e.g. Lit to match the scene, natural shadows, wearing a grey suit'
            : 'Optional. e.g. Wearing a fitted black hoodie, lit to match the scene, feet planted on the ground with natural shadows'}
        />
        <div className="studio-prompt__meta">
          <span className="muted small">{prompt.length}/{STUDIO_PROMPT_MAX}</span>
          {prompt && <button type="button" className="link small" onClick={() => onChange('')}>Clear</button>}
        </div>
        <GptWriter
          kind="video"
          value={prompt}
          onApply={(text) => onChange(text.slice(0, STUDIO_PROMPT_MAX))}
          maxLength={STUDIO_PROMPT_MAX}
          context={{ background, replaceOne: pickOne, location: locationName }}
        />
        {advice.map((a) => <p key={a} className="warn small">{a}</p>)}
        <div className="composer__ideas">
          {IDEAS.map((g) => (
            <div key={g.group} className="composer__idea-group">
              <span className="muted small">{g.group}</span>
              {g.items.map((item) => (
                <button key={item} type="button" className="chip-btn" disabled={prompt.toLowerCase().includes(item.toLowerCase())} onClick={() => add(item)}>
                  + {item}
                </button>
              ))}
            </div>
          ))}
        </div>
        <details className="studio-prompt__sent" open={showSent} onToggle={(e) => setShowSent(e.currentTarget.open)}>
          <summary>What the engine sends</summary>
          {preview ? (
            <ol>
              {preview.map((s) => (
                <li key={s.label}>
                  <span className="small"><strong>{s.label}</strong> <span className="muted">· {s.engine}</span></span>
                  <p className="studio-prompt__sent-text">{s.text}</p>
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted small">Loading…</p>
          )}
        </details>
      </div>
    </Card>
  );
}
