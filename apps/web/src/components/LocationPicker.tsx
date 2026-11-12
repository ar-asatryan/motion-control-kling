import { useEffect } from 'react';
import type { LocationSnapshot } from '@vmc/core';
import { api } from '../api/ApiClient';
import { orderedViews } from '../locations';
import { useAppStore } from '../state/AppStore';
import { Icon } from './ui';

/** Locations a job can use: built, with at least one captured view. */
export function useUsableLocations(): LocationSnapshot[] {
  const locations = useAppStore((s) => s.locations);
  return locations.filter((l) => l.status === 'ready' && l.views.length > 0);
}

/**
 * Pick a 3D location and which of its views to send. `multiple` lets several
 * views go along (video edits take them as extra reference images); otherwise
 * exactly one view is the scene.
 */
export function LocationPicker({
  locationId,
  onLocationChange,
  viewIds,
  onViewIdsChange,
  multiple,
  maxViews,
  allowNone,
  tagOffset,
}: {
  locationId?: string;
  onLocationChange: (id: string | undefined) => void;
  viewIds: string[];
  onViewIdsChange: (ids: string[]) => void;
  multiple?: boolean;
  /** How many views fit (multiple mode). */
  maxViews: number;
  allowNone?: boolean;
  /** Views are sent as @image_{tagOffset + 1}… (shown on the thumbnails). */
  tagOffset?: number;
}) {
  const usable = useUsableLocations();
  const all = useAppStore((s) => s.locations);
  const location = usable.find((l) => l.id === locationId);
  const views = location ? orderedViews(location) : [];

  // Default (and re-fit) the selection whenever the location or the room for views changes.
  useEffect(() => {
    if (!location) {
      if (viewIds.length) onViewIdsChange([]);
      return;
    }
    const valid = viewIds.filter((v) => views.some((x) => x.id === v));
    const limit = multiple ? Math.max(0, maxViews) : 1;
    const next = (valid.length ? valid : views.map((v) => v.id)).slice(0, limit);
    if (next.join() !== viewIds.join()) onViewIdsChange(next);
  }, [location?.id, location?.updatedAt, maxViews, multiple]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!usable.length) {
    const building = all.some((l) => l.status === 'generating');
    const needsViews = all.some((l) => l.status === 'ready' && !l.views.length);
    return (
      <div className="location-picker location-picker--empty">
        {Icon.cube}
        <span className="muted small">
          {building ? 'A location is still being built. ' : needsViews ? 'Open your location once to capture its views. ' : 'No 3D locations yet. '}
          <a href="#/locations">Open 3D Locations</a>
        </span>
      </div>
    );
  }

  const toggle = (id: string) => {
    if (!multiple) return onViewIdsChange([id]);
    if (viewIds.includes(id)) return onViewIdsChange(viewIds.filter((v) => v !== id));
    if (viewIds.length >= maxViews) return;
    // Keep the location's order (main view first).
    onViewIdsChange(views.map((v) => v.id).filter((v) => v === id || viewIds.includes(v)));
  };

  return (
    <div className="location-picker">
      <div className="location-picker__list" role="radiogroup" aria-label="3D location">
        {allowNone && (
          <button type="button" role="radio" aria-checked={!location} className={`location-chip ${!location ? 'is-active' : ''}`} onClick={() => onLocationChange(undefined)}>
            <span className="location-chip__none">{Icon.x}</span>
            <span>None</span>
          </button>
        )}
        {usable.map((l) => (
          <button key={l.id} type="button" role="radio" aria-checked={l.id === locationId} className={`location-chip ${l.id === locationId ? 'is-active' : ''}`} onClick={() => onLocationChange(l.id)}>
            <img src={api.locationCoverUrl(l)} alt="" />
            <span title={l.name}>{l.name}</span>
          </button>
        ))}
        <a className="location-chip location-chip--link" href="#/locations">{Icon.cube}<span>Manage…</span></a>
      </div>
      {location && (
        <>
          <div className="location-picker__views">
            {views.map((v) => {
              const index = viewIds.indexOf(v.id);
              const on = index !== -1;
              const full = multiple && !on && viewIds.length >= maxViews;
              return (
                <button key={v.id} type="button" className={`location-view ${on ? 'is-on' : ''}`} disabled={full} title={full ? 'No room for more images with this model' : v.name} onClick={() => toggle(v.id)} aria-pressed={on}>
                  <img src={api.locationViewUrl(location.id, v)} alt={v.name} />
                  {on && <span className="attachment__tag">{multiple ? `@image_${(tagOffset ?? 0) + index + 1}` : 'scene'}</span>}
                  <span className="location-view__name">{v.name}</span>
                </button>
              );
            })}
          </div>
          <p className="muted small">
            {multiple
              ? `${viewIds.length} view${viewIds.length === 1 ? '' : 's'} sent${maxViews < views.length ? ` (room for ${maxViews})` : ''} · more angles keep the place more consistent`
              : 'Your character is placed into this view; it sets the camera angle.'}
            {location.keep.length ? ` · keeps ${location.keep.join(', ')}` : ''}
          </p>
        </>
      )}
    </div>
  );
}
