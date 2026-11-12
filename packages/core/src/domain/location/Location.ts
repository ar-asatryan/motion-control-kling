import { randomUUID } from 'node:crypto';
import { ConflictError, NotFoundError, type AppError, type SerializedError } from '../../common/errors.js';

/**
 * A 3D location: a textured 3D model of a place (generated with Meshy or
 * imported as .glb) plus everything that keeps it looking the same in every
 * video — its lighting, the list of things that must not change, and camera
 * views rendered from the model. Those views are sent to the video models as
 * reference images, so every clip that uses the location sees the same walls,
 * goods, stones and light.
 */

export type LocationStatus = 'generating' | 'ready' | 'failed';
/** `text`: Meshy Text to 3D. `image`: Meshy (Multi-)Image to 3D. `import`: a .glb the user brought. */
export type LocationSource = 'text' | 'image' | 'import';
export type Meshy3DModel = 'meshy-7.1' | 'meshy-6' | 'meshy-6-lite';
export type Meshy3DTaskKind = 'text-to-3d' | 'image-to-3d' | 'multi-image-to-3d';

export interface LocationGeneration {
  kind: Meshy3DTaskKind;
  model: Meshy3DModel;
  /** What the place looks like (Text to 3D, and texturing guidance for photos). */
  prompt?: string;
  /** Photos the model is built from (`image` source), in the job folder. */
  imagePaths?: string[];
  /** Text to 3D runs a geometry pass, then a texture pass. */
  previewTaskId?: string;
  taskId?: string;
  /** Meshy credits charged so far. */
  cost?: number;
}

export type LightingPreset = 'daylight' | 'golden' | 'overcast' | 'night' | 'studio' | 'interior';

/** How the location is lit. Renders and prompts both use it, so the light stays the same everywhere. */
export interface LocationLighting {
  preset: LightingPreset;
  /** Direction the key light comes from, degrees around the scene (0 = from the camera's front). */
  azimuth: number;
  /** Height of the key light above the horizon, degrees. */
  elevation: number;
  /** Key light strength, 0–3. */
  intensity: number;
  /** -1 cool … 0 neutral … 1 warm. */
  warmth: number;
  /** Overall brightness (tone-mapping exposure), 0.3–2. */
  exposure: number;
}

export interface CameraPose {
  position: [number, number, number];
  target: [number, number, number];
  /** Vertical field of view, degrees. */
  fov: number;
}

/** A still rendered from the 3D model; what video models actually see. */
export interface LocationView {
  id: string;
  name: string;
  imagePath: string;
  width: number;
  height: number;
  camera: CameraPose;
  /** Identifies the lighting it was rendered with; the app re-renders views whose key no longer matches. */
  lightingKey: string;
  /** The model version it was rendered from (1 for views made before versions existed). */
  modelVersion?: number;
  createdAt: number;
  updatedAt: number;
}

/** How a model version came to be. */
export type ModelVersionKind = 'original' | 'edited' | 'retextured' | 'rebuilt';

/** One saved state of the location's 3D model; the user can go back to any of them. */
export interface LocationModelVersion {
  version: number;
  kind: ModelVersionKind;
  /** Short description of the change ("Erased 2 pieces", "Retextured: red brick walls"). */
  label: string;
  modelPath: string;
  thumbnailPath?: string;
  /** Meshy credits this version cost. */
  cost?: number;
  createdAt: number;
}

/** A Meshy change to the model that is running (or failed) — the location stays usable meanwhile. */
export interface LocationEdit {
  kind: 'retexture' | 'rebuild';
  /** What the user asked for. */
  prompt: string;
  /** Rebuild: the Meshy model; retexture always uses Meshy's latest texturing model. */
  model?: Meshy3DModel;
  /** Retexture: an optional style picture, stored in the location folder. */
  styleImagePath?: string;
  /** Rebuild runs a geometry pass, then a texture pass, like Text to 3D. */
  previewTaskId?: string;
  taskId?: string;
  cost?: number;
  progress: number;
  /** The model version the edit started from. */
  baseVersion: number;
  startedAt: number;
  error?: SerializedError;
}

export interface LocationSnapshot {
  id: string;
  name: string;
  /** What the place is, in words (used in every prompt). */
  description: string;
  /** Things that must look the same in every frame ("stone walls", "shelves of goods"). */
  keep: string[];
  status: LocationStatus;
  progress: number;
  source: LocationSource;
  /** The textured model (.glb) once ready. */
  modelPath?: string;
  /** Meshy's own preview render, used until a view is captured. */
  thumbnailPath?: string;
  generation?: LocationGeneration;
  lighting: LocationLighting;
  views: LocationView[];
  /** The view used first (and as the scene for generated videos). */
  primaryViewId?: string;
  /** The version of the 3D model in use; `modelPath` is its file. */
  modelVersion: number;
  /** Every saved state of the model, oldest first (the current one included). */
  versions: LocationModelVersion[];
  /** A Meshy edit (retexture / rebuild) in progress or failed. */
  edit?: LocationEdit;
  error?: SerializedError;
  createdAt: number;
  updatedAt: number;
}

export const LIGHTING_PRESETS: Record<LightingPreset, Omit<LocationLighting, 'preset'>> = {
  daylight: { azimuth: 35, elevation: 55, intensity: 1.6, warmth: 0.05, exposure: 1 },
  golden: { azimuth: 70, elevation: 12, intensity: 1.8, warmth: 0.85, exposure: 1.05 },
  overcast: { azimuth: 20, elevation: 70, intensity: 0.6, warmth: -0.15, exposure: 1.1 },
  night: { azimuth: -40, elevation: 35, intensity: 0.35, warmth: -0.7, exposure: 0.75 },
  studio: { azimuth: 30, elevation: 40, intensity: 1.2, warmth: 0, exposure: 1 },
  interior: { azimuth: -25, elevation: 60, intensity: 1, warmth: 0.45, exposure: 0.95 },
};

export const DEFAULT_LIGHTING: LocationLighting = { preset: 'studio', ...LIGHTING_PRESETS.studio };

/** The lighting in words, for prompts. */
export function describeLighting(l: LocationLighting): string {
  const base: Record<LightingPreset, string> = {
    daylight: 'bright natural daylight',
    golden: 'low golden-hour sunlight',
    overcast: 'soft, diffuse overcast light',
    night: 'dim night-time light',
    studio: 'even, neutral studio light',
    interior: 'warm indoor lighting',
  };
  const tone = l.warmth > 0.35 ? 'warm' : l.warmth < -0.35 ? 'cool' : 'neutral';
  const a = ((l.azimuth % 360) + 540) % 360 - 180; // -180…180, 0 = from the front
  const side = Math.abs(a) < 30 ? 'from the front' : Math.abs(a) > 150 ? 'from behind' : a > 0 ? `from the ${Math.abs(a) > 110 ? 'back ' : ''}right` : `from the ${Math.abs(a) > 110 ? 'back ' : ''}left`;
  const height = l.elevation < 20 ? 'low, casting long shadows' : l.elevation > 60 ? 'from high above' : 'at a medium height';
  const strength = l.intensity < 0.5 ? 'faint' : l.intensity > 1.5 ? 'strong' : 'moderate';
  return `${base[l.preset]}, ${tone} in colour, with a ${strength} key light coming ${side}, ${height}`;
}

export class Location {
  private constructor(private state: LocationSnapshot) {}

  static forGeneration(name: string, source: 'text' | 'image', description: string, generation: LocationGeneration): Location {
    const now = Date.now();
    return new Location({
      id: randomUUID(),
      name,
      description,
      keep: [],
      status: 'generating',
      progress: 0,
      source,
      generation: { ...generation },
      lighting: { ...DEFAULT_LIGHTING },
      views: [],
      modelVersion: 1,
      versions: [],
      createdAt: now,
      updatedAt: now,
    });
  }

  static forImport(name: string, description: string): Location {
    const now = Date.now();
    return new Location({
      id: randomUUID(),
      name,
      description,
      keep: [],
      status: 'generating',
      progress: 0,
      source: 'import',
      lighting: { ...DEFAULT_LIGHTING },
      views: [],
      modelVersion: 1,
      versions: [],
      createdAt: now,
      updatedAt: now,
    });
  }

  static restore(snapshot: LocationSnapshot): Location {
    const state = structuredClone(snapshot);
    // Locations saved before model versions existed: their model is version 1.
    state.modelVersion ??= 1;
    state.versions ??= [];
    if (!state.versions.length && state.status === 'ready' && state.modelPath) {
      state.versions.push(Location.originalVersion(state));
    }
    return new Location(state);
  }

  private static originalVersion(state: LocationSnapshot): LocationModelVersion {
    const label = state.source === 'import' ? 'Imported model' : state.source === 'image' ? 'Built by Meshy from photos' : 'Built by Meshy from the description';
    return { version: 1, kind: 'original', label, modelPath: state.modelPath!, thumbnailPath: state.thumbnailPath, cost: state.generation?.cost, createdAt: state.createdAt };
  }

  get id(): string {
    return this.state.id;
  }

  get name(): string {
    return this.state.name;
  }

  get status(): LocationStatus {
    return this.state.status;
  }

  get source(): LocationSource {
    return this.state.source;
  }

  get generation(): Readonly<LocationGeneration> | undefined {
    return this.state.generation;
  }

  get views(): readonly LocationView[] {
    return this.state.views;
  }

  get lighting(): Readonly<LocationLighting> {
    return this.state.lighting;
  }

  get isReady(): boolean {
    return this.state.status === 'ready' && Boolean(this.state.modelPath);
  }

  view(viewId: string): LocationView {
    const view = this.state.views.find((v) => v.id === viewId);
    if (!view) throw new NotFoundError('View', viewId);
    return view;
  }

  /** Views in the order they should be sent: the primary one first. */
  orderedViews(): LocationView[] {
    const primary = this.state.primaryViewId;
    return [...this.state.views].sort((a, b) => Number(b.id === primary) - Number(a.id === primary) || a.createdAt - b.createdAt);
  }

  update(patch: { name?: string; description?: string; keep?: string[]; lighting?: LocationLighting }): void {
    if (patch.name !== undefined) this.state.name = patch.name;
    if (patch.description !== undefined) this.state.description = patch.description;
    if (patch.keep !== undefined) this.state.keep = patch.keep;
    if (patch.lighting !== undefined) this.state.lighting = { ...patch.lighting };
    this.touch();
  }

  setSourceImages(paths: string[]): void {
    this.requireGeneration().imagePaths = [...paths];
    this.touch();
  }

  recordPreviewTask(taskId: string): void {
    this.requireGeneration().previewTaskId = taskId;
    this.touch();
  }

  recordTask(taskId: string): void {
    this.requireGeneration().taskId = taskId;
    this.touch();
  }

  addCost(credits: number): void {
    const g = this.requireGeneration();
    g.cost = (g.cost ?? 0) + credits;
    this.touch();
  }

  reportProgress(progress: number): void {
    this.state.progress = Math.max(this.state.progress, Math.min(99, Math.round(progress)));
    this.touch();
  }

  markReady(model: { modelPath: string; thumbnailPath?: string }): void {
    this.state.status = 'ready';
    this.state.progress = 100;
    this.state.modelPath = model.modelPath;
    if (model.thumbnailPath) this.state.thumbnailPath = model.thumbnailPath;
    this.state.error = undefined;
    if (!this.state.versions.length) {
      this.state.modelVersion = 1;
      this.state.versions.push(Location.originalVersion(this.state));
    }
    this.touch();
  }

  get modelVersion(): number {
    return this.state.modelVersion;
  }

  get versions(): readonly LocationModelVersion[] {
    return this.state.versions;
  }

  get edit(): Readonly<LocationEdit> | undefined {
    return this.state.edit;
  }

  get isEditing(): boolean {
    return Boolean(this.state.edit && !this.state.edit.error);
  }

  version(version: number): LocationModelVersion {
    const v = this.state.versions.find((x) => x.version === version);
    if (!v) throw new NotFoundError('Model version', String(version));
    return v;
  }

  /** Saves a new state of the model and makes it current. Returns versions dropped to stay within `keep`. */
  addModelVersion(v: Omit<LocationModelVersion, 'version' | 'createdAt'>, keep: number): LocationModelVersion[] {
    const version = Math.max(0, ...this.state.versions.map((x) => x.version)) + 1;
    this.state.versions.push({ ...v, version, createdAt: Date.now() });
    this.useVersion(version);
    const dropped: LocationModelVersion[] = [];
    // Keep the original and the newest ones; drop the oldest edits beyond the limit.
    while (this.state.versions.length > keep) {
      const oldest = this.state.versions.find((x) => x.kind !== 'original' && x.version !== this.state.modelVersion);
      if (!oldest) break;
      dropped.push(oldest);
      this.state.versions = this.state.versions.filter((x) => x !== oldest);
    }
    return dropped;
  }

  /** Switches the model to a saved version (views rendered from another version become out of date). */
  useVersion(version: number): void {
    const v = this.version(version);
    this.state.modelVersion = v.version;
    this.state.modelPath = v.modelPath;
    if (v.thumbnailPath) this.state.thumbnailPath = v.thumbnailPath;
    this.touch();
  }

  removeVersion(version: number): LocationModelVersion {
    const v = this.version(version);
    if (v.version === this.state.modelVersion) throw new ConflictError('This is the model in use; switch to another version first');
    if (v.kind === 'original') throw new ConflictError('The original model is always kept');
    this.state.versions = this.state.versions.filter((x) => x !== v);
    this.touch();
    return v;
  }

  startEdit(edit: Omit<LocationEdit, 'progress' | 'startedAt' | 'baseVersion'>): void {
    if (this.isEditing) throw new ConflictError('Meshy is already changing this location; wait for it to finish or cancel it');
    this.state.edit = { ...edit, progress: 0, baseVersion: this.state.modelVersion, startedAt: Date.now() };
    this.touch();
  }

  recordEditTask(patch: Pick<LocationEdit, 'previewTaskId'> | Pick<LocationEdit, 'taskId'>): void {
    Object.assign(this.requireEdit(), patch);
    this.touch();
  }

  addEditCost(credits: number): void {
    const e = this.requireEdit();
    e.cost = (e.cost ?? 0) + credits;
    this.touch();
  }

  reportEditProgress(progress: number): void {
    const e = this.requireEdit();
    e.progress = Math.max(e.progress, Math.min(99, Math.round(progress)));
    this.touch();
  }

  failEdit(error: AppError): void {
    this.requireEdit().error = error.toJSON();
    this.touch();
  }

  /** Ends the edit (finished, cancelled or dismissed); returns it so its files can be cleaned up. */
  clearEdit(): LocationEdit | undefined {
    const edit = this.state.edit;
    this.state.edit = undefined;
    this.touch();
    return edit;
  }

  private requireEdit(): LocationEdit {
    if (!this.state.edit) throw new ConflictError('No edit is running for this location');
    return this.state.edit;
  }

  markFailed(error: AppError): void {
    this.state.status = 'failed';
    this.state.error = error.toJSON();
    this.touch();
  }

  addView(view: LocationView): void {
    this.state.views.push(view);
    this.state.primaryViewId ??= view.id;
    this.touch();
  }

  replaceViewImage(viewId: string, image: Pick<LocationView, 'imagePath' | 'width' | 'height' | 'camera' | 'lightingKey' | 'modelVersion'>): LocationView {
    const view = this.view(viewId);
    Object.assign(view, image, { updatedAt: Date.now() });
    this.touch();
    return view;
  }

  renameView(viewId: string, name: string): void {
    this.view(viewId).name = name;
    this.touch();
  }

  removeView(viewId: string): LocationView {
    const view = this.view(viewId);
    this.state.views = this.state.views.filter((v) => v.id !== viewId);
    if (this.state.primaryViewId === viewId) this.state.primaryViewId = this.state.views[0]?.id;
    this.touch();
    return view;
  }

  setPrimaryView(viewId: string): void {
    this.view(viewId);
    this.state.primaryViewId = viewId;
    this.touch();
  }

  toSnapshot(): LocationSnapshot {
    return structuredClone(this.state);
  }

  private requireGeneration(): LocationGeneration {
    if (!this.state.generation) throw new ConflictError('This location was not generated');
    return this.state.generation;
  }

  private touch(): void {
    this.state.updatedAt = Date.now();
  }
}
