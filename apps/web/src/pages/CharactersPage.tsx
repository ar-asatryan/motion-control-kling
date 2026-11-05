import { useState } from 'react';
import { api } from '../api/ApiClient';
import { CharacterTile } from '../components/CharacterPicker';
import { GenerateCharacterForm } from '../components/GenerateCharacterForm';
import { Card, DropZone, EmptyState, Icon } from '../components/ui';
import { store, useAppStore } from '../state/AppStore';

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
    if (!confirm('Delete this character?')) return;
    try {
      await api.deleteCharacter(id);
      store.remove('characters', id);
    } catch (error) {
      store.toast('error', (error as Error).message);
    }
  };

  return (
    <div className="page">
      <header className="page__header">
        <div>
          <h1>Characters</h1>
          <p className="muted">Your reusable cast. Upload references or design new ones with Meshy AI.</p>
        </div>
      </header>

      <div className="grid-2">
        <Card title="Upload a reference">
          <DropZone accept="image/png,image/jpeg,image/webp" onFile={upload} compact>
            <div className="dropzone__icon">{Icon.upload}</div>
            <strong>{uploading ? 'Uploading…' : 'Drop an image or click to browse'}</strong>
            <span className="muted">Full or upper body, head visible, no extreme poses</span>
          </DropZone>
        </Card>
        <Card title="Design with Meshy AI">
          <GenerateCharacterForm />
        </Card>
      </div>

      {loaded && !characters.length ? (
        <EmptyState icon={Icon.characters} title="No characters yet" />
      ) : (
        <div className="tiles tiles--lg">
          {characters.map((c) => (
            <CharacterTile key={c.id} character={c}>
              <span className="tile__actions">
                <button className="icon-btn" title="Rename" onClick={() => void rename(c.id, c.name)}>✎</button>
                <button className="icon-btn" title="Delete" onClick={() => void remove(c.id)}>{Icon.trash}</button>
              </span>
            </CharacterTile>
          ))}
        </div>
      )}
    </div>
  );
}
