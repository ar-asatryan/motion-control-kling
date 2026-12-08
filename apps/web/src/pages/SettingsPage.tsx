import { useEffect, useState } from 'react';
import type { Diagnostics, PublicSettings, SecretState, SettingsPatch } from '@vmc/core';
import { api } from '../api/ApiClient';
import { Card, Field, Icon, Spinner } from '../components/ui';
import { desktop } from '../desktop';
import { store, useAppStore } from '../state/AppStore';

export function SettingsPage() {
  const settings = useAppStore((s) => s.settings);
  const [diagnostics, setDiagnostics] = useState<Diagnostics>();
  const [checking, setChecking] = useState(false);

  const check = async () => {
    setChecking(true);
    try {
      setDiagnostics(await api.diagnostics());
    } catch (error) {
      store.toast('error', (error as Error).message);
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void check();
  }, [settings]);

  if (!settings) return null;

  return (
    <div className="page">
      <header className="page__header">
        <div>
          <h1>Settings</h1>
          <p className="muted">Keys are stored locally in <code>{settings.dataDir}/settings.json</code> and never sent back to the browser.</p>
        </div>
        {desktop && (
          <button className="btn" onClick={() => void desktop!.openDataFolder()}>
            {Icon.folder} Open data folder
          </button>
        )}
      </header>

      <Card title="System status" actions={<button className="btn btn--sm" onClick={() => void check()} disabled={checking}>{checking ? <Spinner /> : Icon.retry} Re-check</button>}>
        {diagnostics ? (
          <ul className="checks">
            <Check label="ffmpeg" check={diagnostics.ffmpeg} />
            <Check label="Kling API" check={diagnostics.kling} />
            <Check label="Meshy API" check={diagnostics.meshy} />
            <Check label="OpenAI API" check={diagnostics.openai} />
            <Check label="Cloud storage" check={diagnostics.storage} />
          </ul>
        ) : (
          <Spinner />
        )}
      </Card>

      <ProvidersForm settings={settings} />
      <StorageForm settings={settings} />
    </div>
  );
}

function Check({ label, check }: { label: string; check: { ok: boolean; detail: string } }) {
  return (
    <li className={`check ${check.ok ? 'is-ok' : 'is-bad'}`}>
      <span className="check__icon">{check.ok ? Icon.check : Icon.x}</span>
      <strong>{label}</strong>
      <span className="muted">{check.detail}</span>
    </li>
  );
}

async function save(patch: SettingsPatch, message: string): Promise<boolean> {
  try {
    store.setSettings(await api.updateSettings(patch));
    store.toast('success', message);
    return true;
  } catch (error) {
    store.toast('error', (error as Error).message);
    return false;
  }
}

function SecretInput({ state, value, onChange, placeholder }: { state: SecretState; value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <input
      type="password"
      autoComplete="off"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={state.isSet ? `Saved (${state.hint}) — type to replace` : placeholder}
    />
  );
}

function ProvidersForm({ settings }: { settings: PublicSettings }) {
  const [klingKey, setKlingKey] = useState('');
  const [meshyKey, setMeshyKey] = useState('');
  const [openaiKey, setOpenaiKey] = useState('');
  const [openaiModel, setOpenaiModel] = useState(settings.openai.model);
  const [klingBase, setKlingBase] = useState(settings.kling.baseUrl);
  const [klingPath, setKlingPath] = useState(settings.kling.motionControlPath);
  const [meshyModel, setMeshyModel] = useState(settings.meshy.imageModel);
  const [concurrency, setConcurrency] = useState(settings.pipeline.maxConcurrentJobs);
  const [encoders, setEncoders] = useState(settings.pipeline.encoderWorkers);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await save(
      {
        kling: { ...(klingKey ? { apiKey: klingKey } : {}), baseUrl: klingBase, motionControlPath: klingPath },
        meshy: { ...(meshyKey ? { apiKey: meshyKey } : {}), imageModel: meshyModel },
        openai: { ...(openaiKey ? { apiKey: openaiKey } : {}), ...(openaiModel.trim() ? { model: openaiModel.trim() } : {}) },
        pipeline: { maxConcurrentJobs: concurrency, encoderWorkers: encoders },
      },
      'Provider settings saved',
    );
    if (ok) {
      setKlingKey('');
      setMeshyKey('');
      setOpenaiKey('');
    }
  };

  return (
    <Card title="AI providers">
      <form className="stack" onSubmit={submit}>
        <div className="grid-2">
          <Field label="Kling API key" hint={<>Create one in the <a href="https://kling.ai/document-api/api/get-started/authentication" target="_blank" rel="noreferrer">Kling console</a>.</>}>
            <SecretInput state={settings.kling.apiKey} value={klingKey} onChange={setKlingKey} placeholder="Paste your Kling API key" />
          </Field>
          <Field label="Meshy API key" hint={<>From <a href="https://docs.meshy.ai/api/quick-start" target="_blank" rel="noreferrer">Meshy API docs</a>. Used to design characters.</>}>
            <SecretInput state={settings.meshy.apiKey} value={meshyKey} onChange={setMeshyKey} placeholder="msy_…" />
          </Field>
          <Field label="Kling API base URL">
            <input value={klingBase} onChange={(e) => setKlingBase(e.target.value)} />
          </Field>
          <Field label="Kling motion-control endpoint" hint="Change to target another model version without code changes.">
            <input value={klingPath} onChange={(e) => setKlingPath(e.target.value)} />
          </Field>
          <Field label="Meshy image model">
            <select value={meshyModel} onChange={(e) => setMeshyModel(e.target.value)}>
              {['nano-banana-pro', 'nano-banana', 'nano-banana-2', 'nano-banana-2-lite', 'gpt-image-2'].map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          </Field>
          <Field label="OpenAI API key (optional)" hint={<>From <a href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer">platform.openai.com</a>. Powers “Write with GPT”, which turns a rough idea into a full prompt.</>}>
            <SecretInput state={settings.openai.apiKey} value={openaiKey} onChange={setOpenaiKey} placeholder="sk-…" />
          </Field>
          <Field label="OpenAI model" hint="Model used to write prompts (OPENAI_MODEL).">
            <input value={openaiModel} onChange={(e) => setOpenaiModel(e.target.value)} placeholder="gpt-5.5" />
          </Field>
          <Field label="Jobs running at once" hint="Jobs start right away and wait on Kling side by side. When Kling is at your plan's parallel-task limit, a job waits for a free slot instead of failing.">
            <input type="number" min={1} max={32} value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))} />
          </Field>
          <Field label="Video encodes at once" hint={`ffmpeg work (preparing, stitching) shared by all jobs. 0 = automatic (${settings.pipeline.encoderWorkersAuto} on this computer).`}>
            <input type="number" min={0} max={16} value={encoders} onChange={(e) => setEncoders(Number(e.target.value))} />
          </Field>
        </div>
        <div className="row row--end">
          {settings.kling.apiKey.isSet && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => void save({ kling: { apiKey: '' } }, 'Kling key removed')}>
              Remove Kling key
            </button>
          )}
          {settings.meshy.apiKey.isSet && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => void save({ meshy: { apiKey: '' } }, 'Meshy key removed')}>
              Remove Meshy key
            </button>
          )}
          {settings.openai.apiKey.isSet && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => void save({ openai: { apiKey: '' } }, 'OpenAI key removed')}>
              Remove OpenAI key
            </button>
          )}
          <button className="btn btn--primary">Save providers</button>
        </div>
      </form>
    </Card>
  );
}

function StorageForm({ settings }: { settings: PublicSettings }) {
  const s = settings.storage;
  const [endpoint, setEndpoint] = useState(s.endpoint ?? '');
  const [region, setRegion] = useState(s.region);
  const [bucket, setBucket] = useState(s.bucket ?? '');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [forcePathStyle, setForcePathStyle] = useState(s.forcePathStyle);
  const [publicBaseUrl, setPublicBaseUrl] = useState(s.publicBaseUrl ?? '');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await save(
      {
        storage: {
          endpoint,
          region,
          bucket,
          forcePathStyle,
          publicBaseUrl,
          ...(accessKeyId ? { accessKeyId } : {}),
          ...(secretAccessKey ? { secretAccessKey } : {}),
        },
      },
      'Storage settings saved',
    );
    if (ok) {
      setAccessKeyId('');
      setSecretAccessKey('');
    }
  };

  return (
    <Card title="Cloud storage (S3-compatible, optional)" subtitle={settings.uploads.via === 's3'
      ? 'Uploads are staged in this bucket for Kling to download; temporary files are deleted after each job.'
      : settings.uploads.tunnel.installed && settings.uploads.tunnel.enabled
        ? 'Not required: without a bucket, uploads are shared with Kling through a private, temporary Cloudflare tunnel while each job runs. A bucket is more robust for heavy use. Works with AWS S3, Cloudflare R2, MinIO, Backblaze B2.'
        : 'Kling downloads the motion video from a link. Configure a bucket here — or skip it and install cloudflared (brew install cloudflared) to share uploads through a temporary private link instead.'}>
      <form className="stack" onSubmit={submit}>
        <div className="grid-2">
          <Field label="Endpoint" hint="Leave empty for AWS S3. R2: https://<account>.r2.cloudflarestorage.com">
            <input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://…" />
          </Field>
          <Field label="Region" hint="R2 uses “auto”.">
            <input value={region} onChange={(e) => setRegion(e.target.value)} />
          </Field>
          <Field label="Bucket">
            <input value={bucket} onChange={(e) => setBucket(e.target.value)} />
          </Field>
          <Field label="Public base URL (optional)" hint="If set, public URLs are used instead of presigned links.">
            <input value={publicBaseUrl} onChange={(e) => setPublicBaseUrl(e.target.value)} placeholder="https://pub-….r2.dev" />
          </Field>
          <Field label="Access key ID">
            <SecretInput state={s.accessKeyId} value={accessKeyId} onChange={setAccessKeyId} />
          </Field>
          <Field label="Secret access key">
            <SecretInput state={s.secretAccessKey} value={secretAccessKey} onChange={setSecretAccessKey} />
          </Field>
        </div>
        <label className="checkbox">
          <input type="checkbox" checked={forcePathStyle} onChange={(e) => setForcePathStyle(e.target.checked)} /> Force path-style URLs (MinIO)
        </label>
        <div className="row row--end">
          <button className="btn btn--primary">Save storage</button>
        </div>
      </form>
    </Card>
  );
}
