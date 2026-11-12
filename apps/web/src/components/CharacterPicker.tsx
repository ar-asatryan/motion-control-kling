import type { CharacterSnapshot } from '@vmc/core';
import { api } from '../api/ApiClient';
import { Icon, Spinner } from './ui';

export function CharacterTile({
  character,
  selected,
  onSelect,
  children,
}: {
  character: CharacterSnapshot;
  selected?: boolean;
  onSelect?: () => void;
  children?: React.ReactNode;
}) {
  const ready = character.status === 'ready';
  return (
    <div
      className={`tile ${selected ? 'is-selected' : ''} ${onSelect && ready ? 'is-clickable' : ''}`}
      onClick={ready ? onSelect : undefined}
      role={onSelect ? 'button' : undefined}
      aria-pressed={onSelect ? selected : undefined}
    >
      <div className="tile__media">
        {ready ? (
          <img src={api.characterImageUrl(character)} alt={character.name} loading="lazy" />
        ) : character.status === 'generating' ? (
          <div className="tile__placeholder">
            <Spinner />
            <span>{character.progress}%</span>
          </div>
        ) : (
          <div className="tile__placeholder tile__placeholder--bad">
            {Icon.x}
            <span>Failed</span>
          </div>
        )}
        {selected && <span className="tile__check">{Icon.check}</span>}
        {character.source !== 'upload' && <span className="tile__tag">{character.source === 'kling' ? 'Kling' : 'Meshy'}</span>}
      </div>
      <div className="tile__footer">
        <span className="tile__name" title={character.name}>
          {character.name}
        </span>
        {children}
      </div>
      {character.status === 'failed' && character.error && <p className="tile__error">{character.error.message}</p>}
    </div>
  );
}
