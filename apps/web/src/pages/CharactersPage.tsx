import { useState } from 'react';
import { api } from '../api/ApiClient';
import { CharacterTile } from '../components/CharacterPicker';
import { CharacterCreator } from '../components/CharacterCreator';
import { Card, DropZone, EmptyState, Icon } from '../components/ui';
import { store, useAppStore } from '../state/AppStore';
import { href, navigate } from '../state/router';

export function CharactersPage() {
  const characters = useAppStore((s) => s.characters);
  const loaded = useAppStore((s) => s.loaded);
  const [uploading, setUploading] = useState(false);

  const upload = async (file: File) => {
    setUploading(true);
    try {
      store.upsert('characters', await api.uploadCharacter(file.name.replace(/\.[^.]+$/, ''), file));
    } catch (error) {
      store.toast('error', (error as Error).message);
    } finally {
      setUploading(false);
    }
  };

  const rename = async (id: string, current: string) => {
    const name = prompt('Rename character', current)?.trim();
    if (!name || name === current) return;
    try {
      store.upsert('characters', await api.renameCharacter(id, name));
    } catch (error) {
      store.toast('error', (error as Error).message);
    }
  };

  const remove = async (id: string) => {
    const name = characters.find((c) => c.id === id)?.name ?? 'this character';
    if (!confirm(`Delete “${name}” and all its pictures? This cannot be undone. Videos already made with it keep their results.`)) return;
    try {
      await api.deleteCharacter(id);
      store.remove('characters', id);
      store.toast('success', `Deleted “${name}”`);
    } catch (error) {
      store.toast('error', (error as Error).message);
    }
  };

  return (
    <div className="page">
      <header className="page__header">
        <div>
          <h1>Characters</h1>
          <p className="muted">Your reusable cast. Upload references or design new ones with Kling or Meshy AI. Click a character to crop, change or delete it.</p>
        </div>
      </header>

      <div className="characters-top">
        <Card title="Design with AI" subtitle="Describe a person, pick a look, generate a few takes with Kling or Meshy and keep the best.">
          <CharacterCreator />
        </Card>
        <Card title="Upload a reference">
          <DropZone accept="image/png,image/jpeg,image/webp" onFile={upload} compact>
            <div className="dropzone__icon">{Icon.upload}</div>
            <strong>{uploading ? 'Uploading…' : 'Drop an image or click to browse'}</strong>
            <span className="muted">Full or upper body, head visible, no extreme poses</span>
          </DropZone>
        </Card>
      </div>

      {loaded && !characters.length ? (
        <EmptyState icon={Icon.characters} title="No characters yet" />
      ) : (
        <div className="tiles tiles--lg">
          {characters.map((c) => (
            <CharacterTile key={c.id} character={c} onSelect={() => navigate({ name: 'character', id: c.id })}>
              <span className="tile__actions" onClick={(e) => e.stopPropagation()}>
                <a className="icon-btn" title="Edit picture, versions…" href={href({ name: 'character', id: c.id })}>✎</a>
                <button className="icon-btn" title="Rename" onClick={() => void rename(c.id, c.name)}>Aa</button>
                <button className="icon-btn" title="Delete" onClick={() => void remove(c.id)}>{Icon.trash}</button>
              </span>
            </CharacterTile>
          ))}
        </div>
      )}
    </div>
  );
}
