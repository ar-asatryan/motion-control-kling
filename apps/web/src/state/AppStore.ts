import { useSyncExternalStore } from 'react';
import type { AppEventMap, CharacterSnapshot, CreditsSnapshot, JobSnapshot, LocationSnapshot, PublicSettings } from '@vmc/core';
import { api, type ApiClient, type LocationCosts } from '../api/ApiClient';

/** A Studio form filled in from elsewhere. */
export interface StudioPrefill {
  /** Where the settings came from (changes the note Studio shows). */
  source?: 'job' | 'character';
  characterId?: string;
  prompt?: string;
  orientation?: 'image' | 'video';
  resolution?: '720p' | '1080p';
  audio?: 'original' | 'off';
  background?: 'video' | 'character' | 'location';
  locationId?: string;
  /** The job replaced one person; the person must be picked again in the new video. */
  replaceOne?: boolean;
  video?: File;
  videoUrl?: string;
}

export type ConnectionState = 'connecting' | 'online' | 'offline';

export interface Toast {
  id: number;
  kind: 'info' | 'success' | 'error';
  message: string;
}

export interface AppState {
  connection: ConnectionState;
  loaded: boolean;
  jobs: JobSnapshot[];
  characters: CharacterSnapshot[];
  locations: LocationSnapshot[];
  /** Meshy credits per location build, by model. */
  locationCosts: LocationCosts | null;
  /** Meshy credits for a retexture. */
  retextureCost: number | null;
  settings: PublicSettings | null;
  credits: CreditsSnapshot | null;
  creditsLoading: boolean;
  toasts: Toast[];
}

type Listener = () => void;

const CREDITS_POLL_MS = 120_000;

/**
 * Single source of truth for the UI. Hydrates from REST, then stays live via
 * Server-Sent Events; React components subscribe with `useAppStore`.
 */
export class AppStore {
  private state: AppState = {
    connection: 'connecting',
    loaded: false,
    jobs: [],
    characters: [],
    locations: [],
    locationCosts: null,
    retextureCost: null,
    settings: null,
    credits: null,
    creditsLoading: false,
    toasts: [],
  };
  private readonly listeners = new Set<Listener>();
  private source?: EventSource;
  private toastSeq = 0;

  constructor(private readonly client: ApiClient) {}

  getState = (): AppState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Opens the event stream; every (re)connect triggers a full resync. */
  connect(): void {
    if (this.source) return;
    const source = new EventSource(this.client.eventsUrl());
    this.source = source;
    source.addEventListener('ready', () => {
      this.set({ connection: 'online' });
      void this.refresh();
    });
    source.onerror = () => this.set({ connection: source.readyState === EventSource.CLOSED ? 'offline' : 'connecting' });

    this.on(source, 'job.updated', (job) => this.upsert('jobs', job));
    this.on(source, 'job.deleted', ({ id }) => this.set({ jobs: this.state.jobs.filter((j) => j.id !== id) }));
    this.on(source, 'character.updated', (c) => this.upsert('characters', c));
    this.on(source, 'character.deleted', ({ id }) => this.set({ characters: this.state.characters.filter((c) => c.id !== id) }));
    this.on(source, 'location.updated', (l) => this.upsert('locations', l));
    this.on(source, 'location.deleted', ({ id }) => this.remove('locations', id));
    this.on(source, 'settings.updated', (settings) => this.set({ settings }));
    this.on(source, 'credits.updated', (credits) => this.set({ credits }));

    // Settings include machine state the server cannot push (e.g. a tool the
    // user just installed), so re-check whenever the user comes back to the app.
    window.addEventListener('focus', () => {
      void this.refreshSettings();
      void this.refreshCredits();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void this.refreshSettings();
    });
    // Balances can also change outside this app (top-ups, other clients).
    setInterval(() => {
      if (document.visibilityState === 'visible') void this.refreshCredits();
    }, CREDITS_POLL_MS);
  }

  /** Silently re-reads settings; returns the fresh value (or undefined on failure). */
  async refreshSettings(): Promise<PublicSettings | undefined> {
    try {
      const settings = await this.client.getSettings();
      this.set({ settings });
      return settings;
    } catch {
      return undefined;
    }
  }

  /** Reads provider balances; `force` skips the server's short cache (the refresh button). */
  async refreshCredits(force = false): Promise<void> {
    this.set({ creditsLoading: true });
    try {
      this.set({ credits: await this.client.getCredits(force) });
    } catch {
      // Keep the last known balances; the meter shows how old they are.
    } finally {
      this.set({ creditsLoading: false });
    }
  }

  async refresh(): Promise<void> {
    void this.refreshCredits();
    try {
      const [jobs, characters, settings, locations] = await Promise.all([
        this.client.listJobs(),
        this.client.listCharacters(),
        this.client.getSettings(),
        this.client.listLocations(),
      ]);
      this.set({ jobs, characters, settings, locations: locations.locations, locationCosts: locations.costs, retextureCost: locations.retextureCost ?? null, loaded: true });
    } catch (error) {
      this.toast('error', `Could not load data: ${(error as Error).message}`);
    }
  }

  upsert<K extends 'jobs' | 'characters' | 'locations'>(key: K, item: AppState[K][number]): void {
    const list = this.state[key] as Array<{ id: string; updatedAt: number; createdAt: number }>;
    const index = list.findIndex((x) => x.id === item.id);
    let next: typeof list;
    if (index === -1) {
      next = [item, ...list].sort((a, b) => b.createdAt - a.createdAt);
    } else {
      if (list[index]!.updatedAt > item.updatedAt) return; // stale event
      next = list.slice();
      next[index] = item;
    }
    this.set({ [key]: next } as Partial<AppState>);
  }

  remove(key: 'jobs' | 'characters' | 'locations', id: string): void {
    this.set({ [key]: (this.state[key] as Array<{ id: string }>).filter((x) => x.id !== id) } as Partial<AppState>);
  }

  /** A location chosen elsewhere (e.g. "Use in Studio") that a form should start with. */
  pendingLocationId?: string;

  /** Settings Studio should open with (e.g. "Open in Studio with these settings" on a job). */
  pendingStudio?: StudioPrefill;

  setSettings(settings: PublicSettings): void {
    this.set({ settings });
  }

  toast(kind: Toast['kind'], message: string): void {
    const id = ++this.toastSeq;
    this.set({ toasts: [...this.state.toasts, { id, kind, message }] });
    setTimeout(() => this.dismissToast(id), kind === 'error' ? 8_000 : 4_000);
  }

  dismissToast(id: number): void {
    this.set({ toasts: this.state.toasts.filter((t) => t.id !== id) });
  }

  private on<K extends keyof AppEventMap>(source: EventSource, event: K, handler: (payload: AppEventMap[K]) => void): void {
    source.addEventListener(event, (e) => handler(JSON.parse((e as MessageEvent<string>).data) as AppEventMap[K]));
  }

  private set(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  }
}

export const store = new AppStore(api);

export function useAppStore<T>(selector: (state: AppState) => T): T {
  return useSyncExternalStore(store.subscribe, () => selector(store.getState()));
}
