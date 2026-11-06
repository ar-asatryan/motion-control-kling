import type {
  CharacterSnapshot,
  Diagnostics,
  GenerateCharacterRequest,
  JobSnapshot,
  PublicSettings,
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
  background: 'video' | 'character';
}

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
      data.append(key, String(value));
    }
    if (form.video) data.append('video', form.video, form.video.name);
    return (await this.upload<{ job: JobSnapshot }>('/jobs', data, onProgress)).job;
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

  jobMediaUrl(id: string, asset: 'source' | 'motion' | 'output' | 'poster' | 'character' | 'scene', version?: number): string {
    return `${this.base}/jobs/${id}/media/${asset}${version ? `?v=${version}` : ''}`;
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

  async generateCharacter(request: GenerateCharacterRequest): Promise<CharacterSnapshot> {
    return (await this.json<{ character: CharacterSnapshot }>('POST', '/characters/generate', request)).character;
  }

  async renameCharacter(id: string, name: string): Promise<CharacterSnapshot> {
    return (await this.json<{ character: CharacterSnapshot }>('PATCH', `/characters/${id}`, { name })).character;
  }

  async deleteCharacter(id: string): Promise<void> {
    await this.json('DELETE', `/characters/${id}`);
  }

  characterImageUrl(character: Pick<CharacterSnapshot, 'id' | 'updatedAt'>): string {
    return `${this.base}/characters/${character.id}/image?v=${character.updatedAt}`;
  }

  // ── System ────────────────────────────────────────────────────────────
  async getSettings(): Promise<PublicSettings> {
    return (await this.json<{ settings: PublicSettings }>('GET', '/settings')).settings;
  }

  async updateSettings(patch: SettingsPatch): Promise<PublicSettings> {
    return (await this.json<{ settings: PublicSettings }>('PUT', '/settings', patch)).settings;
  }

  async diagnostics(): Promise<Diagnostics> {
    return (await this.json<{ diagnostics: Diagnostics }>('GET', '/diagnostics')).diagnostics;
  }

  eventsUrl(): string {
    return `${this.base}/events`;
  }

  // ── Transport ─────────────────────────────────────────────────────────
  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (response.status === 204) return undefined as T;
    const payload = (await response.json().catch(() => ({}))) as { error?: SerializedError } & T;
    if (!response.ok) throw new ApiError(response.status, payload.error ?? { code: 'INTERNAL', message: response.statusText });
    return payload;
  }

  /** XHR-based upload so large videos can report progress. */
  private upload<T>(path: string, data: FormData, onProgress?: UploadProgress): Promise<T> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${this.base}${path}`);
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
