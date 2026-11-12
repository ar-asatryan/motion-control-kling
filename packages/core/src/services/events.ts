import type { PublicSettings } from '../config/ConfigManager.js';
import type { CharacterSnapshot } from '../domain/character/Character.js';
import type { JobSnapshot } from '../domain/job/types.js';
import type { LocationSnapshot } from '../domain/location/Location.js';
import type { CreditsSnapshot } from './CreditsService.js';
import { TypedEventEmitter } from '../common/TypedEventEmitter.js';

export interface AppEventMap {
  'job.updated': JobSnapshot;
  'job.deleted': { id: string };
  'character.updated': CharacterSnapshot;
  'character.deleted': { id: string };
  'location.updated': LocationSnapshot;
  'location.deleted': { id: string };
  'settings.updated': PublicSettings;
  'credits.updated': CreditsSnapshot;
}

export type AppEventName = keyof AppEventMap;

/** Application-wide event bus; transports (SSE, IPC) subscribe to it. */
export class AppEventBus extends TypedEventEmitter<AppEventMap> {}

/** Reason attached to aborts caused by process shutdown (as opposed to user cancellation). */
export class ShutdownSignal extends Error {
  constructor() {
    super('Application is shutting down');
    this.name = 'ShutdownSignal';
  }
}
