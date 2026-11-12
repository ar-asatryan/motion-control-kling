# Motion Control Studio

Replace the performer in any video with your own character.
**Input:** a motion reference video + a character. **Output:** the same performance, played by your character.

- **Kling Motion Control 3.0** transfers the motion.
- **Replace one person**: in a video with several people, drag a box around the one to replace. **Kling 3.0 Omni video edit** swaps only that person for your character; everyone else keeps their look and movements. Clips over 15 s are edited in parts and joined back with the original audio (up to 30 s; same price as Motion Control: 0.9 units/s at 720p, 1.2 at 1080p).
- **Character creator**: describe a person, pick style, framing, pose and background, then generate 1, 2 or 4 takes with **Kling AI** (`kling-v3` image model) or **Meshy**. It can also restyle an existing character.
- Runs as a **desktop app** (Electron) and as a **web app**. Both share one engine, one API and one UI.

---

## Quick start

Prerequisites: Node ≥ 22, ffmpeg and cloudflared (`brew install ffmpeg cloudflared`).

```bash
npm install
cp .env.example .env        # optional: you can also enter keys in Settings
```

| Goal | Command | Then |
| --- | --- | --- |
| **Desktop app** | `npm run desktop` | A native window opens |
| **Web app** | `npm run web` | Open http://127.0.0.1:8787 |
| **Web, auto-reload** | `npm run dev` | Open http://localhost:5173 |
| **Desktop, auto-reload** | `npm run dev:desktop` | A native window opens |

**Auto-reload (dev mode).**
- **UI changes** (`apps/web`) hot-reload in place, so the page keeps its state.
- **Changes to engine, server or desktop code, or to `.env`,** restart the backend automatically. For desktop, that means the Electron app restarts.
- Running jobs are checkpointed and resume after a restart.
- Desktop dev mode keeps its data separate from the regular desktop app, in `~/Library/Application Support/Motion Control Studio (Dev)`, so the two can run side by side.
- Web and desktop dev modes use different ports (5173/8787 and 5174/8788), so they can run together too.

In the app, open **Settings** and add:
1. **Kling API key**. Required.
2. **Meshy API key**. Needed to keep the **video's background** (the default) and for AI character design. Without it, choose *Background → Character photo*.
3. **Credits and limits.** The meter at the top right shows the remaining Kling units against your pack size, and your Meshy credits. Click it to see:
   - **Limits:** video minutes left at 720p and 1080p, parallel jobs allowed, whether Kling image generation is available, and roughly how many Meshy images are left.
   - **Resource packs**, with their expiry dates.
   - **Spend** for this session, today and the last 30 days.

   Kling balances are corrected from the live charge history, because pack balances can lag by up to 12 h. The meter refreshes after every job.
4. **Storage: nothing to configure** if `cloudflared` is installed. Kling only fetches the motion video by URL. Without a bucket, an uploaded video stays on your machine and is shared with Kling through a temporary, private Cloudflare tunnel, using a random link that expires and is revoked when the job finishes. For heavy use you can configure an **S3-compatible bucket** instead (Cloudflare R2, AWS S3, MinIO or Backblaze B2). A bucket always takes priority. You can also submit a public video **URL**.

---

## Architecture

```
┌───────────── apps/desktop (Electron) ─────────────┐     ┌──── browser ────┐
│ DesktopApplication ─ hardened BrowserWindow + IPC │     │                 │
│        │ in-process                               │     │  apps/web       │
│        ▼                                          │     │  (React UI)     │
│  apps/server  ApiServer (Fastify: REST + SSE)  ◄──┼─────┤                 │
│        │                                          │     └─────────────────┘
│        ▼                                          │
│  packages/core  MotionControlApp (composition root)
│    ├─ JobService / CharacterService   (use cases)
│    ├─ JobScheduler          (bounded concurrency, cancel, graceful shutdown)
│    ├─ MotionControlPipeline (ordered, resumable PipelineSteps)
│    ├─ Job / Character       (aggregates with an explicit state machine)
│    ├─ KlingClient / MeshyClient ◄─ HttpClient (auth, retries, timeouts)
│    ├─ MediaProcessor / FFmpegToolchain (probe + conform media to Kling limits)
│    ├─ AssetStorageRouter    (S3AssetStorage, else TunnelAssetStorage:
│    │                          FileShareServer + CloudflaredTunnel)
│    └─ JobRepository / CharacterRepository ◄─ JsonFileRepository (atomic writes)
└───────────────────────────────────────────────────┘
```

### Job lifecycle (state machine)

```
queued → preparing_character → preparing_video → composing_scene → uploading_assets → submitting
       → generating → downloading → finalizing → succeeded
any active stage → failed | cancelled        failed | cancelled → queued (retry)
```

| Stage | What happens | Checkpoint |
| --- | --- | --- |
| `preparing_character` | Image rescaled to at least 300 px, padded into the 1:2.5–2.5:1 aspect range, alpha flattened, exported as JPEG | `characterImagePath` |
| `preparing_video` | Probe; enforce the 3 s minimum; trim to 10 s / 30 s depending on orientation; scale into 340–3850 px; H.264 MP4 under 100 MB. Compliant URLs pass through untouched | `motionVideoPath` / `motionVideoUrl` |
| `composing_scene` | **Keeps the video's background** (default). Kling keeps the scene of its reference image, so Meshy (image-to-image) first redraws the video's first frame with your character in place of the performer, keeping the background, framing, lighting and pose. That image becomes Kling's reference. The Meshy task id is checkpointed, so a restart never pays twice. Skipped when Background = *Character photo* | `firstFramePath`, `sceneImagePath` |
| `uploading_assets` | Upload to the bucket and presign, or share through the tunnel. Without a bucket the image goes inline as base64. Dead tunnel links (after a restart) are re-shared | `motionVideoUrl`, `characterImageRef` |
| `submitting` | `POST /motion-control/kling-3.0` with an idempotent `external_task_id` | `klingTaskId` |
| `generating` | Poll `GET /tasks` and show progress | `resultUrl` |
| `downloading` | Stream the result to disk (Kling keeps results for only 30 days) | `outputPath` |
| `finalizing` | Probe the output, extract a poster frame, delete temporary bucket objects | `outputInfo`, `posterPath` |

**Resumability.** Every stage is idempotent and checkpointed to disk. If the app quits or crashes mid-job, the job resumes on next launch from the stage it was in. It never re-submits a task Kling already accepted, so you never pay twice.

### Data layout

```
<data dir>/
  settings.json                 # keys entered in Settings (override .env)
  characters/<id>/character.json, original.png | meshy.png
  locations/<id>/location.json, model.glb, thumbnail.png, photos/*, views/*.png
  jobs/<id>/job.json
           inputs/source.*      # your upload
           work/motion.mp4, character.jpg   # Kling-conformant media
           output/result.mp4, poster.jpg
```

Desktop data dir: `~/Library/Application Support/Motion Control Studio/data`. Web: `./.data`.

### REST API

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/jobs`, `/api/jobs/:id` | |
| `POST` | `/api/jobs` | multipart (`video` file) or JSON (`videoUrl`), plus `characterId`, `prompt`, `orientation` (`video`/`image`), `resolution` (`720p`/`1080p`), `audio` (`original`/`off`) |
| `POST` | `/api/jobs/:id/cancel`, `/api/jobs/:id/retry` | |
| `DELETE` | `/api/jobs/:id` | finished jobs only |
| `GET` | `/api/jobs/:id/media/:asset` | `source`, `motion`, `character`, `output`, `poster`; supports range requests; add `?download=1` to download |
| `GET`/`POST` | `/api/characters`, `/api/characters/upload`, `/api/characters/generate` | Generate takes `provider` (`kling`/`meshy`), `prompt`, `negativePrompt`, `aspectRatio`, `resolution` (`1k`/`2k`, Kling), `variants` (1–4), `referenceCharacterId`; returns `characters` |
| `PATCH`/`DELETE` | `/api/characters/:id` | |
| `GET` | `/api/locations`, `/api/locations/:id` | list also returns Meshy `costs` per model |
| `POST` | `/api/locations/generate` | JSON `{ name, prompt, model }` → Meshy Text to 3D (preview + refine) |
| `POST` | `/api/locations/from-images`, `/api/locations/import` | multipart: 1–4 `images` (Meshy Image/Multi-Image to 3D), or one `.glb` in `model` |
| `PATCH`/`DELETE` | `/api/locations/:id` | `name`, `description`, `keep[]`, `lighting` |
| `POST`/`PUT`/`PATCH`/`DELETE` | `/api/locations/:id/views[/:viewId]` | rendered views: `image` + `camera` (JSON) + `lightingKey`; PATCH `{ name?, primary? }` |
| `GET` | `/api/locations/:id/model`, `/cover`, `/views/:viewId/image` | |
| `GET`/`PUT` | `/api/settings` | secrets are write-only and never returned |
| `GET` | `/api/credits` | Per provider: `remaining`/`total`, `lines` (packs), `limits` (video left, parallel jobs, image generation) and `spent`. Kling reads `/account/costs` plus `/account/billing/package`, spaced 1 s apart. Cached 30 s; `?refresh=1` forces a re-read. Also pushed as `credits.updated` |
| `GET` | `/api/diagnostics`, `/api/health` | |
| `GET` | `/api/events` | Server-Sent Events: `job.updated`, `character.updated`, … |

### 3D locations

A location is a 3D model of a place (Meshy, or your own `.glb`). In the app you
light it (one lighting setup per location), list what must never change, and
capture camera views; the views are rendered locally with three.js, so they cost
nothing and always agree with each other. Jobs copy the views they use, so later
changes never affect a finished job.

- **Edit a finished video** (`POST /api/jobs/:id/edit` with `locationId`, `locationViewIds`): the views are sent to Kling Omni after any attached images, with a prompt that names the place, its light and the keep list. Every part of a long video gets the same references.
- **Generate a new video** (`POST /api/jobs` with `background: "location"`, `locationId`, `locationViewId`): Meshy places the character into the chosen view (posed like the video's first frame), and Kling Motion Control animates that image.

## Tips for good results (from Kling's guidance)

- **Motion video:** one person, whole body (or upper body) visible, a single continuous shot with no cuts or camera moves, and moderate speed.
- **Character:** head and body clearly visible, not upside down or lying flat, and proportions that match the video. Don't drive a half-body image with full-body motion.
- **Replacing one person:** mark them on a frame where they are fully visible and not overlapping anyone. Adding a short description ("man in the red jacket") helps Kling pick the right person.
- **Orientation:** *Match video* allows clips up to 30 s. *Match image* keeps the image's facing direction but limits clips to 10 s. If the output looks distorted, try the other one.
