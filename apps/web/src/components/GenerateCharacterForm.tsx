import { useState } from 'react';
import type { CharacterSnapshot, MeshyAspectRatio } from '@vmc/core';
import { api } from '../api/ApiClient';
import { store, useAppStore } from '../state/AppStore';
import { Field, Icon, Segmented } from './ui';

/** Designs a new character with Meshy (text-to-image or restyle of an existing one). */
export function GenerateCharacterForm({ onCreated }: { onCreated?: (c: CharacterSnapshot) => void }) {
  const characters = useAppStore((s) => s.characters);
  const meshyReady = useAppStore((s) => s.settings?.meshy.apiKey.isSet ?? false);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [reference, setReference] = useState('');
  const [aspect, setAspect] = useState<MeshyAspectRatio>('9:16');
  const [busy, setBusy] = useState(false);

  const readyCharacters = characters.filter((c) => c.status === 'ready');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const character = await api.generateCharacter({
        name: name.trim() || 'Meshy character',
        prompt,
        aspectRatio: aspect,
        referenceCharacterId: reference || undefined,
      });
      store.upsert('characters', character);
      store.toast('info', 'Meshy is designing your character…');
      setPrompt('');
      setName('');
      onCreated?.(character);
    } catch (error) {
      store.toast('error', (error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!meshyReady) {
    return (
      <p className="notice">
        Add your Meshy API key in <a href="#/settings">Settings</a> to design characters with AI.
      </p>
    );
  }

  return (
    <form className="stack" onSubmit={submit}>
      <div className="grid-2">
        <Field label="Name">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Cyber Samurai" maxLength={80} />
        </Field>
        <Field label="Restyle from (optional)" hint="Uses an existing character as visual reference">
          <select value={reference} onChange={(e) => setReference(e.target.value)}>
            <option value="">— Text only —</option>
            {readyCharacters.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="Describe the character" hint="Full body, clearly visible limbs and head, neutral standing pose works best for motion transfer.">
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={3}
          required
          minLength={3}
          placeholder="Full-body portrait of a cyberpunk samurai in matte black armor with neon blue accents, standing, plain studio background"
        />
      </Field>
      <div className="row row--between">
        <Segmented<MeshyAspectRatio>
          value={aspect}
          onChange={setAspect}
          options={[
            { value: '9:16', label: '9:16' },
            { value: '3:4', label: '3:4' },
            { value: '1:1', label: '1:1' },
            { value: '16:9', label: '16:9' },
          ]}
        />
        <button className="btn btn--primary" disabled={busy || prompt.trim().length < 3}>
          {Icon.sparkle} {busy ? 'Starting…' : 'Generate with Meshy'}
        </button>
      </div>
    </form>
  );
}
