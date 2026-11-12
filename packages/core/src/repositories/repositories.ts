import path from 'node:path';
import type { Logger } from '../common/Logger.js';
import { Character, type CharacterSnapshot } from '../domain/character/Character.js';
import { Job } from '../domain/job/Job.js';
import { Location, type LocationSnapshot } from '../domain/location/Location.js';
import type { JobSnapshot } from '../domain/job/types.js';
import { JsonFileRepository } from './JsonFileRepository.js';

export class JobRepository extends JsonFileRepository<Job, JobSnapshot> {
  constructor(dataDir: string, logger: Logger) {
    super(path.join(dataDir, 'jobs'), 'job.json', 'Job', logger.child({ scope: 'jobs-repo' }));
  }

  protected toSnapshot(job: Job): JobSnapshot {
    return job.toSnapshot();
  }

  protected fromSnapshot(snapshot: JobSnapshot): Job {
    return Job.restore(snapshot);
  }

  /** Jobs that were mid-flight when the process stopped. */
  listInterrupted(): Job[] {
    return this.list()
      .filter((s) => s.status !== 'succeeded' && s.status !== 'failed' && s.status !== 'cancelled')
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((s) => Job.restore(s));
  }

  referencesLocation(locationId: string): JobSnapshot[] {
    return this.list().filter((s) => s.input.location?.locationId === locationId);
  }

  referencesCharacter(characterId: string): JobSnapshot[] {
    return this.list().filter((s) => s.input.characterId === characterId);
  }
}

export class CharacterRepository extends JsonFileRepository<Character, CharacterSnapshot> {
  constructor(dataDir: string, logger: Logger) {
    super(path.join(dataDir, 'characters'), 'character.json', 'Character', logger.child({ scope: 'characters-repo' }));
  }

  protected toSnapshot(character: Character): CharacterSnapshot {
    return character.toSnapshot();
  }

  protected fromSnapshot(snapshot: CharacterSnapshot): Character {
    return Character.restore(snapshot);
  }

  protected override normalize(snapshot: CharacterSnapshot): CharacterSnapshot {
    return Character.restore(snapshot).toSnapshot();
  }
}

export class LocationRepository extends JsonFileRepository<Location, LocationSnapshot> {
  constructor(dataDir: string, logger: Logger) {
    super(path.join(dataDir, 'locations'), 'location.json', 'Location', logger.child({ scope: 'locations-repo' }));
  }

  protected toSnapshot(location: Location): LocationSnapshot {
    return location.toSnapshot();
  }

  protected fromSnapshot(snapshot: LocationSnapshot): Location {
    return Location.restore(snapshot);
  }

  /** Locations saved before model versions existed get their model as version 1. */
  protected override normalize(snapshot: LocationSnapshot): LocationSnapshot {
    return Location.restore(snapshot).toSnapshot();
  }
}
