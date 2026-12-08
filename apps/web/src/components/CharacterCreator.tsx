import { useEffect, useMemo, useState } from 'react';
import type { CharacterSnapshot, ImageAspectRatio, ImageProvider, ImageResolution } from '@vmc/core';
import { api } from '../api/ApiClient';
import { buildPrompt, DEFAULT_CHOICES, DEFAULT_NEGATIVE, IDEAS, OPTIONS, type PromptChoices } from '../characterPrompt';
import { store, useAppStore } from '../state/AppStore';
import { GptWriter } from './GptWriter';
import { Field, Icon, Segmented } from './ui';

const ENGINE_NAMES: Record<ImageProvider, string> = { kling: 'Kling', meshy: 'Meshy' };

/**
 * Prompt-driven character design. Builds a Motion-Control-friendly prompt
 * from a short description plus a few choices (style, framing, pose,
 * background), lets the user fine-tune the final text, and generates one or
 * more takes with Kling or Meshy. Each take lands in the library.
 */
export function CharacterCreator({ onCreated }: { onCreated?: (c: CharacterSnapshot) => void }) {
  const characters = useAppStore((s) => s.characters);
  const settings = useAppStore((s) => s.settings);
  const klingLimits = useAppStore((s) => s.credits?.kling.limits);
  const ready: Record<ImageProvider, boolean> = {
    kling: settings?.kling.apiKey.isSet ?? false,
    meshy: settings?.meshy.apiKey.isSet ?? false,
  };

  const [engine, setEngine] = useState<ImageProvider>(ready.kling || !ready.meshy ? 'kling' : 'meshy');
  const [name, setName] = useState('');
  const [choices, setChoices] = useState<PromptChoices>(DEFAULT_CHOICES);
  const [customPrompt, setCustomPrompt] = useState<string | null>(null);
  const [negative, setNegative] = useState(DEFAULT_NEGATIVE);
  const [reference, setReference] = useState('');
  const [aspect, setAspect] = useState<ImageAspectRatio>('9:16');
  const [resolution, setResolution] = useState<ImageResolution>('1k');
  const [variants, setVariants] = useState<'1' | '2' | '4'>('2');
  const [busy, setBusy] = useState(false);

  // Settings load after first render; pick an engine that has a key once they do.
  useEffect(() => {
    if (!ready[engine] && (ready.kling || ready.meshy)) setEngine(ready.kling ? 'kling' : 'meshy');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready.kling, ready.meshy]);

  const built = useMemo(() => buildPrompt(choices), [choices]);
  const prompt = customPrompt ?? built;
  const readyCharacters = characters.filter((c) => c.status === 'ready');
  const imagePackMissing = engine === 'kling' && klingLimits?.find((l) => l.label === 'Character design')?.blocking;
  const set = <K extends keyof PromptChoices>(key: K, value: PromptChoices[K]) => setChoices((c) => ({ ...c, [key]: value }));
  const count = Number(variants);
  const canSubmit = ready[engine] && !busy && (customPrompt !== null ? customPrompt.trim().length >= 3 : choices.subject.trim().length >= 3);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const created = await api.generateCharacters({
        provider: engine,
        name: name.trim() || defaultName(choices.subject),
        prompt,
        negativePrompt: engine === 'kling' && !reference ? negative : undefined,
        aspectRatio: aspect,
        resolution,
        referenceCharacterId: reference || undefined,
        variants: count,
      });
      for (const c of created) store.upsert('characters', c);
      store.toast('info', `${ENGINE_NAMES[engine]} is designing ${created.length > 1 ? `${created.length} takes` : 'your character'}…`);
      onCreated?.(created[0]!);
    } catch (error) {
      store.toast('error', (error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!ready.kling && !ready.meshy) {
    return (
      <p className="notice">
        Add a Kling or Meshy API key in <a href="#/settings">Settings</a> to design characters with AI.
      </p>
    );
  }

  return (
    <form className="creator" onSubmit={submit}>
      <div className="row row--between creator__engine">
        <Segmented<ImageProvider>
          value={engine}
          onChange={setEngine}
          options={[
            { value: 'kling', label: 'Kling AI', hint: ready.kling ? 'Kling image model (kling-v3)' : 'Add a Kling key in Settings' },
            { value: 'meshy', label: 'Meshy', hint: ready.meshy ? 'Meshy image model' : 'Add a Meshy key in Settings' },
          ]}
        />
        <span className="muted creator__hint">Describe a fictional person — not a real or famous one.</span>
      </div>
      {!ready[engine] && (
        <p className="notice">
          {ENGINE_NAMES[engine]} has no API key yet — add it in <a href="#/settings">Settings</a>.
        </p>
      )}
      {imagePackMissing && (
        <p className="warn">
          Your Kling account shows no image resource pack, so Kling may refuse image tasks. Buy one in the Kling console, or switch to Meshy.
        </p>
      )}

      <div className="creator__ideas">
        <span className="muted">Start from</span>
        {IDEAS.map((idea) => (
          <button
            key={idea.label}
            type="button"
            className="chip-btn"
            onClick={() => {
              setChoices((c) => ({ ...c, subject: idea.subject, outfit: idea.outfit }));
              setCustomPrompt(null);
              if (!name.trim()) setName(idea.label);
            }}
          >
            {idea.label}
          </button>
        ))}
      </div>

      <div className="grid-2">
        <Field label="Who is it?" hint="Age, build, face, hair — the more specific, the more consistent.">
          <textarea
            rows={3}
            value={choices.subject}
            onChange={(e) => set('subject', e.target.value)}
            placeholder="a woman in her thirties, tall and athletic, short platinum hair, freckles"
          />
        </Field>
        <Field label="Outfit" hint="Fitted clothes keep the limbs readable for motion transfer.">
          <textarea rows={3} value={choices.outfit} onChange={(e) => set('outfit', e.target.value)} placeholder="black leather jacket, white tee, slim jeans, boots" />
        </Field>
      </div>

      <div className="creator__choices">
        <Choice label="Style" value={choices.style} options={OPTIONS.style} onChange={(v) => set('style', v)} />
        <Choice label="Framing" value={choices.framing} options={OPTIONS.framing} onChange={(v) => set('framing', v)} />
        <Choice label="Pose" value={choices.pose} options={OPTIONS.pose} onChange={(v) => set('pose', v)} />
        <Choice label="Background" value={choices.backdrop} options={OPTIONS.backdrop} onChange={(v) => set('backdrop', v)} />
        <Choice label="Lighting" value={choices.lighting} options={OPTIONS.lighting} onChange={(v) => set('lighting', v)} />
      </div>

      <Field
        label={customPrompt === null ? 'Final prompt (built from your choices)' : 'Final prompt (edited)'}
        hint={
          customPrompt === null ? (
            'Click into the text to fine-tune it.'
          ) : (
            <button type="button" className="link" onClick={() => setCustomPrompt(null)}>
              Rebuild from choices
            </button>
          )
        }
      >
        <textarea
          className="creator__prompt"
          rows={3}
          maxLength={2500}
          value={prompt}
          onChange={(e) => setCustomPrompt(e.target.value)}
        />
      </Field>
      <GptWriter
        kind="character"
        value={prompt}
        idea={customPrompt !== null || choices.subject.trim() || choices.outfit.trim() ? prompt : ''}
        onApply={(text, undo) => setCustomPrompt(undo && text === built ? null : text.slice(0, 2500))}
        onName={(n) => {
          if (!name.trim()) setName(n.slice(0, 70));
        }}
        maxLength={2500}
        context={{
          engine: ENGINE_NAMES[engine],
          style: optionText(OPTIONS.style, choices.style),
          framing: optionText(OPTIONS.framing, choices.framing),
          pose: optionText(OPTIONS.pose, choices.pose),
          background: optionText(OPTIONS.backdrop, choices.backdrop),
          lighting: optionText(OPTIONS.lighting, choices.lighting),
        }}
      />

      <details className="creator__more">
        <summary>More options</summary>
        <div className="grid-2">
          <Field label="Restyle from (optional)" hint="Keeps that character’s look and applies the prompt">
            <select value={reference} onChange={(e) => setReference(e.target.value)}>
              <option value="">— Text only —</option>
              {readyCharacters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          {engine === 'kling' && (
            <Field label="Avoid" hint={reference ? 'Kling ignores this when restyling' : 'Negative prompt'}>
              <input value={negative} onChange={(e) => setNegative(e.target.value)} maxLength={2500} disabled={Boolean(reference)} />
            </Field>
          )}
        </div>
      </details>

      <div className="creator__footer">
        <Field label="Name">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName(choices.subject)} maxLength={70} />
        </Field>
        <Field label="Shape">
          <Segmented<ImageAspectRatio>
            value={aspect}
            onChange={setAspect}
            options={[
              { value: '9:16', label: '9:16', hint: 'Vertical video' },
              { value: '3:4', label: '3:4' },
              { value: '1:1', label: '1:1' },
              { value: '16:9', label: '16:9', hint: 'Horizontal video' },
            ]}
          />
        </Field>
        {engine === 'kling' && (
          <Field label="Quality">
            <Segmented<ImageResolution> value={resolution} onChange={setResolution} options={[{ value: '1k', label: '1K' }, { value: '2k', label: '2K' }]} />
          </Field>
        )}
        <Field label="Takes">
          <Segmented<'1' | '2' | '4'> value={variants} onChange={setVariants} options={[{ value: '1', label: '1' }, { value: '2', label: '2' }, { value: '4', label: '4' }]} />
        </Field>
        <button className="btn btn--primary creator__go" disabled={!canSubmit}>
          {Icon.sparkle} {busy ? 'Starting…' : `Generate ${count > 1 ? `${count} takes` : ''} with ${ENGINE_NAMES[engine]}`.replace('  ', ' ')}
        </button>
      </div>
    </form>
  );
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<{ value: T; label: string; hint?: string }>; onChange: (v: T) => void }) {
  return (
    <div className="creator__choice">
      <span className="field__label">{label}</span>
      <Segmented<T> value={value} onChange={onChange} options={options.map((o) => ({ value: o.value, label: o.label, hint: o.hint }))} />
    </div>
  );
}

/** "Photoreal (photorealistic photo, …)": a choice as GPT should read it. */
function optionText(options: ReadonlyArray<{ value: string; label: string; text?: string }>, value: string): string {
  const o = options.find((x) => x.value === value);
  return o ? (o.text ? `${o.label} (${o.text.replace('{who}', 'the character')})` : o.label) : value;
}

/** "a young woman in her twenties, …" → "Young woman". */
function defaultName(subject: string): string {
  const head = subject.split(/[,.;]/)[0]!.trim().replace(/^(an?|the)\s+/i, '');
  if (!head) return 'New character';
  const short = head.split(/\s+/).slice(0, 3).join(' ');
  return short.charAt(0).toUpperCase() + short.slice(1);
}
