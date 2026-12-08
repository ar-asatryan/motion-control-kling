import type {
  CameraPose,
  CharacterSnapshot,
  CreateLocationRequest,
  LocationSnapshot,
  Meshy3DModel,
  UpdateLocationRequest,
  CreditsSnapshot,
  Diagnostics,
  EditJobRequest,
  GenerateCharacterRequest,
  ModifyCharacterRequest,
  JobSnapshot,
  PublicSettings,
  PromptPreviewRequest,
  PromptPreviewStep,
  PromptWriteRequest,
  PromptWriteResult,
  ReplaceTarget,
  SerializedError,
  SettingsPatch,
} from '@vmc/core';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly payload: SerializedError,
  ) {
    super(payload.message);
    this.name = 'ApiError';
  }

  get code(): string {
    return this.payload.code;
  }
}

export interface CreateJobForm {
  characterId: string;
  video?: File;
  videoUrl?: string;
  prompt?: string;
  title?: string;
  orientation: 'image' | 'video';
  resolution: '720p' | '1080p';
  audio: 'original' | 'off';
  background: 'video' | 'character' | 'location';
  /** Replace only this person; others keep their look and motion. */
  target?: ReplaceTarget;
  /** With background `location`: the 3D location and the view used as the scene. */
  locationId?: string;
  locationViewId?: string;
}

export type LocationCosts = Record<Meshy3DModel, { text: number; image: number; label: string; note: string }>;

export type UploadProgress = (fraction: number) => void;

/** Typed client for the Motion Control REST API. */
export class ApiClient {
  constructor(private readonly base = '/api') {}

  // ── Jobs ──────────────────────────────────────────────────────────────
  async listJobs(): Promise<JobSnapshot[]> {
    return (await this.json<{ jobs: JobSnapshot[] }>('GET', '/jobs')).jobs;
  }

  async createJob(form: CreateJobForm, onProgress?: UploadProgress): Promise<JobSnapshot> {
    const data = new FormData();
    for (const [key, value] of Object.entries(form)) {
      if (value === undefined || value === '' || key === 'video') continue;
      data.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    if (form.video) data.append('video', form.video, form.video.name);
    return (await this.upload<{ job: JobSnapshot }>('/jobs', data, onProgress)).job;
  }

  /** Starts a new job that changes this finished result as the prompt says. */
  async editJob(id: string, form: EditJobRequest & { attachments?: File[] }, onProgress?: UploadProgress): Promise<JobSnapshot> {
    const data = new FormData();
    for (const [key, value] of Object.entries(form)) {
      if (value === undefined || value === '' || key === 'attachments') continue;
      data.append(key, Array.isArray(value) ? value.join(',') : String(value));
    }
    for (const file of form.attachments ?? []) data.append('attachments', file, file.name);
    return (await this.upload<{ job: JobSnapshot }>(`/jobs/${id}/edit`, data, onProgress)).job;
  }

  async previewPrompts(request: PromptPreviewRequest): Promise<PromptPreviewStep[]> {
    return (await this.json<{ steps: PromptPreviewStep[] }>('POST', '/jobs/prompt-preview', request)).steps;
  }

  async cancelJob(id: string): Promise<JobSnapshot> {
    return (await this.json<{ job: JobSnapshot }>('POST', `/jobs/${id}/cancel`)).job;
  }

  async retryJob(id: string): Promise<JobSnapshot> {
    return (await this.json<{ job: JobSnapshot }>('POST', `/jobs/${id}/retry`)).job;
  }

  async deleteJob(id: string): Promise<void> {
    await this.json('DELETE', `/jobs/${id}`);
  }

  jobMediaUrl(id: string, asset: 'source' | 'motion' | 'output' | 'poster' | 'character' | 'scene' | 'target', version?: number): string {
    return `${this.base}/jobs/${id}/media/${asset}${version ? `?v=${version}` : ''}`;
  }

  /** A file saved with a video-editor cut (a clip or the music). */
  jobCutFileUrl(id: string, index: number): string {
    return `${this.base}/jobs/${id}/media/cutfile?n=${index}`;
  }

  /**
   * Saves a video-editor timeline as a new job that renders it. `uploads` are
   * files from the computer (by the key their sources use), `texts` each text
   * layer drawn as a PNG (by text id).
   */
  async createCut(id: string, project: unknown, uploads: Map<string, File>, texts: Map<string, Blob>, onProgress?: UploadProgress): Promise<JobSnapshot> {
    const data = new FormData();
    data.append('project', JSON.stringify(project));
    for (const [key, file] of uploads) data.append(`upload:${key}`, file, file.name);
    for (const [key, blob] of texts) data.append(`text:${key}`, blob, `${key}.png`);
    return (await this.upload<{ job: JobSnapshot }>(`/jobs/${id}/cut`, data, onProgress)).job;
  }

  jobAttachmentUrl(id: string, index: number): string {
    return `${this.base}/jobs/${id}/media/attachment?n=${index}`;
  }

  /** A location view as the job froze it. */
  jobLocationViewUrl(id: string, index: number): string {
    return `${this.base}/jobs/${id}/media/location?n=${index}`;
  }

  jobDownloadUrl(id: string): string {
    return `${this.base}/jobs/${id}/media/output?download=1`;
  }

  // ── Characters ────────────────────────────────────────────────────────
  async listCharacters(): Promise<CharacterSnapshot[]> {
    return (await this.json<{ characters: CharacterSnapshot[] }>('GET', '/characters')).characters;
  }

  async uploadCharacter(name: string, image: File, onProgress?: UploadProgress): Promise<CharacterSnapshot> {
    const data = new FormData();
    data.append('name', name);
    data.append('image', image, image.name);
    return (await this.upload<{ character: CharacterSnapshot }>('/characters/upload', data, onProgress)).character;
  }

  /** Starts one generation per variant; returns the new characters. */
  async generateCharacters(request: GenerateCharacterRequest): Promise<CharacterSnapshot[]> {
    return (await this.json<{ characters: CharacterSnapshot[] }>('POST', '/characters/generate', request)).characters;
  }

  async renameCharacter(id: string, name: string): Promise<CharacterSnapshot> {
    return (await this.json<{ character: CharacterSnapshot }>('PATCH', `/characters/${id}`, { name })).character;
  }

  async deleteCharacter(id: string): Promise<void> {
    await this.json('DELETE', `/characters/${id}`);
  }

  /** Makes `image` the character's new picture; `adjusted` marks a crop/rotate of the current one. */
  async replaceCharacterImage(id: string, image: Blob, options: { fileName: string; kind?: 'upload' | 'adjusted'; label?: string }, onProgress?: UploadProgress): Promise<CharacterSnapshot> {
    const data = new FormData();
    if (options.kind) data.append('kind', options.kind);
    if (options.label) data.append('label', options.label);
    data.append('image', image, options.fileName);
    return (await this.upload<{ character: CharacterSnapshot }>(`/characters/${id}/image`, data, onProgress, 'PUT')).character;
  }

  async modifyCharacter(id: string, request: ModifyCharacterRequest): Promise<CharacterSnapshot> {
    return (await this.json<{ character: CharacterSnapshot }>('POST', `/characters/${id}/modify`, request)).character;
  }

  async cancelCharacterEdit(id: string): Promise<CharacterSnapshot> {
    return (await this.json<{ character: CharacterSnapshot }>('DELETE', `/characters/${id}/edit`)).character;
  }

  async useCharacterVersion(id: string, version: number): Promise<CharacterSnapshot> {
    return (await this.json<{ character: CharacterSnapshot }>('POST', `/characters/${id}/versions/${version}/use`)).character;
  }

  async deleteCharacterVersion(id: string, version: number): Promise<CharacterSnapshot> {
    return (await this.json<{ character: CharacterSnapshot }>('DELETE', `/characters/${id}/versions/${version}`)).character;
  }

  characterVersionImageUrl(id: string, version: number): string {
    return `${this.base}/characters/${id}/versions/${version}/image`;
  }

  characterImageUrl(character: Pick<CharacterSnapshot, 'id' | 'updatedAt'>): string {
    return `${this.base}/characters/${character.id}/image?v=${character.updatedAt}`;
  }

  // ── 3D locations ──────────────────────────────────────────────────────
  async listLocations(): Promise<{ locations: LocationSnapshot[]; costs: LocationCosts; retextureCost: number }> {
    return this.json('GET', '/locations');
  }

  async getLocation(id: string): Promise<{ location: LocationSnapshot; usedByJobs: number }> {
    return this.json('GET', `/locations/${id}`);
  }

  async generateLocation(request: CreateLocationRequest): Promise<LocationSnapshot> {
    return (await this.json<{ location: LocationSnapshot }>('POST', '/locations/generate', request)).location;
  }

  async locationFromImages(form: { name: string; description?: string; model: Meshy3DModel; images: File[] }, onProgress?: UploadProgress): Promise<LocationSnapshot> {
    const data = new FormData();
    data.append('name', form.name);
    if (form.description) data.append('description', form.description);
    data.append('model', form.model);
    for (const image of form.images) data.append('images', image, image.name);
    return (await this.upload<{ location: LocationSnapshot }>('/locations/from-images', data, onProgress)).location;
  }

  async importLocation(name: string, model: File, onProgress?: UploadProgress): Promise<LocationSnapshot> {
    const data = new FormData();
    data.append('name', name);
    data.append('model', model, model.name);
    return (await this.upload<{ location: LocationSnapshot }>('/locations/import', data, onProgress)).location;
  }

  async updateLocation(id: string, patch: UpdateLocationRequest): Promise<LocationSnapshot> {
    return (await this.json<{ location: LocationSnapshot }>('PATCH', `/locations/${id}`, patch)).location;
  }

  async deleteLocation(id: string): Promise<void> {
    await this.json('DELETE', `/locations/${id}`);
  }

  /** Adds a rendered view, or re-renders `viewId`. */
  async saveLocationView(id: string, image: Blob, meta: { name?: string; camera: CameraPose; lightingKey: string; modelVersion?: number }, viewId?: string): Promise<LocationSnapshot> {
    const data = new FormData();
    if (meta.name) data.append('name', meta.name);
    data.append('camera', JSON.stringify(meta.camera));
    data.append('lightingKey', meta.lightingKey);
    if (meta.modelVersion) data.append('modelVersion', String(meta.modelVersion));
    data.append('image', image, 'view.png');
    const path = viewId ? `/locations/${id}/views/${viewId}` : `/locations/${id}/views`;
    return (await this.upload<{ location: LocationSnapshot }>(path, data, undefined, viewId ? 'PUT' : 'POST')).location;
  }

  async updateLocationView(id: string, viewId: string, patch: { name?: string; primary?: boolean }): Promise<LocationSnapshot> {
    return (await this.json<{ location: LocationSnapshot }>('PATCH', `/locations/${id}/views/${viewId}`, patch)).location;
  }

  async deleteLocationView(id: string, viewId: string): Promise<LocationSnapshot> {
    return (await this.json<{ location: LocationSnapshot }>('DELETE', `/locations/${id}/views/${viewId}`)).location;
  }

  /** Saves a model edited in the app as a new version. */
  async saveLocationModel(id: string, model: Blob, label: string, onProgress?: UploadProgress): Promise<LocationSnapshot> {
    const data = new FormData();
    data.append('label', label);
    data.append('model', model, 'model.glb');
    return (await this.upload<{ location: LocationSnapshot }>(`/locations/${id}/model`, data, onProgress, 'PUT')).location;
  }

  /** Meshy Retexture: a new look from a prompt and/or a style picture. */
  async retextureLocation(id: string, prompt: string, image?: File): Promise<LocationSnapshot> {
    const data = new FormData();
    data.append('prompt', prompt);
    if (image) data.append('image', image, image.name);
    return (await this.upload<{ location: LocationSnapshot }>(`/locations/${id}/retexture`, data)).location;
  }

  async rebuildLocation(id: string, request: { prompt: string; model: Meshy3DModel }): Promise<LocationSnapshot> {
    return (await this.json<{ location: LocationSnapshot }>('POST', `/locations/${id}/rebuild`, request)).location;
  }

  async cancelLocationEdit(id: string): Promise<LocationSnapshot> {
    return (await this.json<{ location: LocationSnapshot }>('DELETE', `/locations/${id}/edit`)).location;
  }

  async useLocationVersion(id: string, version: number): Promise<LocationSnapshot> {
    return (await this.json<{ location: LocationSnapshot }>('POST', `/locations/${id}/versions/${version}/use`)).location;
  }

  async deleteLocationVersion(id: string, version: number): Promise<LocationSnapshot> {
    return (await this.json<{ location: LocationSnapshot }>('DELETE', `/locations/${id}/versions/${version}`)).location;
  }

  locationVersionThumbnailUrl(id: string, version: number): string {
    return `${this.base}/locations/${id}/versions/${version}/thumbnail`;
  }

  locationModelUrl(l: Pick<LocationSnapshot, 'id' | 'modelVersion'>): string {
    return `${this.base}/locations/${l.id}/model?v=${l.modelVersion ?? 1}`;
  }

  locationCoverUrl(l: Pick<LocationSnapshot, 'id' | 'updatedAt'>): string {
    return `${this.base}/locations/${l.id}/cover?v=${l.updatedAt}`;
  }

  locationViewUrl(id: string, view: { id: string; updatedAt: number }): string {
    return `${this.base}/locations/${id}/views/${view.id}/image?v=${view.updatedAt}`;
  }

  // ── GPT prompt writer ─────────────────────────────────────────────────
  /** Turns a rough idea into a full prompt for one prompt box. */
  async writePrompt(request: PromptWriteRequest, signal?: AbortSignal): Promise<PromptWriteResult> {
    return this.json<PromptWriteResult>('POST', '/gpt/write', request, signal);
  }

  // ── System ────────────────────────────────────────────────────────────
  async getSettings(): Promise<PublicSettings> {
    return (await this.json<{ settings: PublicSettings }>('GET', '/settings')).settings;
  }

  async updateSettings(patch: SettingsPatch): Promise<PublicSettings> {
    return (await this.json<{ settings: PublicSettings }>('PUT', '/settings', patch)).settings;
  }

  async getCredits(refresh = false): Promise<CreditsSnapshot> {
    return (await this.json<{ credits: CreditsSnapshot }>('GET', `/credits${refresh ? '?refresh=1' : ''}`)).credits;
  }

  async diagnostics(): Promise<Diagnostics> {
    return (await this.json<{ diagnostics: Diagnostics }>('GET', '/diagnostics')).diagnostics;
  }

  eventsUrl(): string {
    return `${this.base}/events`;
  }

  // ── Transport ─────────────────────────────────────────────────────────
  private async json<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`${this.base}${path}`, {
      method,
      signal,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (response.status === 204) return undefined as T;
    const payload = (await response.json().catch(() => ({}))) as { error?: SerializedError } & T;
    if (!response.ok) throw new ApiError(response.status, payload.error ?? { code: 'INTERNAL', message: response.statusText });
    return payload;
  }

  /** XHR-based upload so large videos can report progress. */
  private upload<T>(path: string, data: FormData, onProgress?: UploadProgress, method: 'POST' | 'PUT' = 'POST'): Promise<T> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, `${this.base}${path}`);
      xhr.responseType = 'json';
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
      xhr.onerror = () => reject(new ApiError(0, { code: 'INTERNAL', message: 'Network error — is the server running?' }));
      xhr.onload = () => {
        const payload = xhr.response as ({ error?: SerializedError } & T) | null;
        if (xhr.status >= 200 && xhr.status < 300 && payload) resolve(payload);
        else reject(new ApiError(xhr.status, payload?.error ?? { code: 'INTERNAL', message: `Upload failed (${xhr.status})` }));
      };
      xhr.send(data);
    });
  }
}

export const api = new ApiClient();
