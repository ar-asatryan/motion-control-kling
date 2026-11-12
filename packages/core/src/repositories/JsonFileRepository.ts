import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { NotFoundError } from '../common/errors.js';
import { ensureDir, pathExists, readJson, removePath, writeJsonAtomic } from '../common/fs.js';
import type { Logger } from '../common/Logger.js';

/**
 * Generic repository persisting each entity as `<root>/<id>/<file>`.
 *
 * Entities are cached in memory (the working set is small) and every write is
 * atomic and serialised per id, so concurrent saves can never interleave or
 * leave a torn file behind.
 */
export abstract class JsonFileRepository<TEntity, TSnapshot extends { id: string }> {
  private readonly cache = new Map<string, TSnapshot>();
  private readonly writeChains = new Map<string, Promise<void>>();

  protected constructor(
    readonly rootDir: string,
    private readonly fileName: string,
    private readonly entityName: string,
    protected readonly logger: Logger,
  ) {}

  protected abstract toSnapshot(entity: TEntity): TSnapshot;
  protected abstract fromSnapshot(snapshot: TSnapshot): TEntity;

  /** Brings a record written by an older version up to date as it is loaded. */
  protected normalize(snapshot: TSnapshot): TSnapshot {
    return snapshot;
  }

  async init(): Promise<void> {
    await ensureDir(this.rootDir);
    const entries = await readdir(this.rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(this.rootDir, entry.name, this.fileName);
      if (!(await pathExists(file))) continue;
      try {
        const snapshot = this.normalize(await readJson<TSnapshot>(file));
        this.cache.set(snapshot.id, snapshot);
      } catch (error) {
        this.logger.warn(`Skipping unreadable ${this.entityName} record`, { file, error: (error as Error).message });
      }
    }
    this.logger.info(`Loaded ${this.cache.size} ${this.entityName} record(s)`);
  }

  dirFor(id: string): string {
    return path.join(this.rootDir, id);
  }

  find(id: string): TEntity | undefined {
    const snapshot = this.cache.get(id);
    return snapshot ? this.fromSnapshot(snapshot) : undefined;
  }

  get(id: string): TEntity {
    const entity = this.find(id);
    if (!entity) throw new NotFoundError(this.entityName, id);
    return entity;
  }

  /** Snapshots, newest first. */
  list(): TSnapshot[] {
    return [...this.cache.values()]
      .map((s) => structuredClone(s))
      .sort((a, b) => sortKey(b) - sortKey(a));
  }

  async save(entity: TEntity): Promise<TSnapshot> {
    const snapshot = this.toSnapshot(entity);
    this.cache.set(snapshot.id, snapshot);
    await this.enqueueWrite(snapshot.id, () => writeJsonAtomic(path.join(this.dirFor(snapshot.id), this.fileName), snapshot));
    return structuredClone(snapshot);
  }

  async delete(id: string): Promise<void> {
    if (!this.cache.delete(id)) throw new NotFoundError(this.entityName, id);
    await this.enqueueWrite(id, () => removePath(this.dirFor(id)));
    this.writeChains.delete(id);
  }

  private enqueueWrite(id: string, op: () => Promise<void>): Promise<void> {
    const previous = this.writeChains.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(op);
    this.writeChains.set(id, next);
    return next;
  }
}

function sortKey(snapshot: { id: string }): number {
  const created = (snapshot as { createdAt?: unknown }).createdAt;
  return typeof created === 'number' ? created : 0;
}
