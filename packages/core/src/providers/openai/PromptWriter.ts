import { z } from 'zod';
import { AppError, ConfigurationError, TimeoutError, ValidationError } from '../../common/errors.js';
import type { Logger } from '../../common/Logger.js';
import type { OpenAiConfig } from '../../config/AppConfig.js';
import { tokenUsageFrom, type OpenAiUsageLedger } from '../../services/openai/OpenAiUsageLedger.js';

/** Every prompt box the GPT writer can fill. */
export const PROMPT_KINDS = ['video', 'video-edit', 'character', 'character-edit', 'location', 'location-restyle'] as const;
export type PromptKind = (typeof PROMPT_KINDS)[number];

const contextValue = z.union([z.string().max(2000), z.number(), z.boolean(), z.array(z.string().max(300)).max(20)]);

export const PromptWriteRequestSchema = z.object({
  kind: z.enum(PROMPT_KINDS),
  /** The user's rough idea (or their current prompt to improve). */
  idea: z.string().trim().min(2, 'Write a few words about what you want first').max(6000),
  /** The prompt box's own limit when it is tighter than the kind's default. */
  maxLength: z.number().int().min(40).max(5000).optional(),
  /** Choices around the prompt box (style, background mode, scope…) that the prompt should agree with. */
  context: z.record(z.string().max(60), contextValue).optional(),
});
export type PromptWriteRequest = z.input<typeof PromptWriteRequestSchema>;

export interface PromptWriteResult {
  prompt: string;
  /** One sentence for the user: what GPT added or changed. */
  notes: string;
  model: string;
  /** A short title, for kinds that name what they create (characters, locations). */
  name?: string;
}

interface KindSpec {
  /** Hard limit of the prompt box (validated by the server routes that take this prompt). */
  max: number;
  /** Returns a short title as well. */
  named: boolean;
  instructions: string;
}

const COMMON_RULES = `General rules:
- Keep the user's intent: the same subject, mood and every specific item they named. Add useful detail; never change what they asked for.
- Write in English, whatever language the idea is in.
- Plain, concrete words a generator can draw. No filler like "4k", "8k", "masterpiece", "best quality", "ultra detailed", "trending", no emoji, no markdown, no quotation marks around the prompt, no headings or labels.
- If the user's text is already a good prompt, polish it and keep its structure.
- notes: one short sentence to the user saying what you added or changed (or why something they asked for cannot work here).`;

/** Expert instructions per prompt box, tuned to what that generator needs. */
export const KIND_SPECS: Record<PromptKind, KindSpec> = {
  video: {
    max: 1900,
    named: false,
    instructions: `You are a senior prompt writer for Kling Motion Control, a video model that animates a character image with the exact motion of a reference video.
The app already tells Kling, before your text: the character from the reference image replaces the performer and copies every movement, gesture, timing and facial expression of the reference video, keeping the character's own face, hair and body. Your text is appended after that as "Details: <your text>".

Write the details that make the result look right:
- How the character reads on screen: the outfit with materials, colours and fit, hair and accessories, but only what the user's idea mentions or clearly implies. Never give the character a different face, age or body than their picture.
- Setting: follow the "background" in the context.
  - "character": the scene comes from the character picture; do not invent a new place, describe only light and how the character sits in it.
  - "video": the input video's own background is kept; describe how the character blends into it (matching light, shadows, scale), not a new place.
  - "location": the place comes from a 3D location the app already describes; add only atmosphere that agrees with it (light, weather, time of day).
  - If no background is given, describe the setting only when the user asks for one.
- Lighting and colour: direction, softness and colour temperature, matched to the scene, plus natural contact shadows.
- Framing: steady framing that keeps the whole body in view as in the reference. Do not ask for camera moves; the camera follows the reference video.
- Realism cues that help motion transfer: feet planted on the ground, consistent scale, natural hands and fingers, clothing and hair moving naturally with the body, a stable face and outfit in every frame, no flicker.
- Never describe choreography, dance moves, actions, poses, gestures or timing: all motion comes from the reference video and the prompt cannot change it. If the idea asks for a different movement, keep its look and mood, leave the movement out and say so in notes.
- When "replaceOne" is true, only one marked person is swapped: describe only that person and say the other people stay unchanged.
- Form: 2 to 4 short sentences or comma-separated phrases, 200 to 600 characters.`,
  },
  'video-edit': {
    max: 2100,
    named: false,
    instructions: `You are a senior prompt writer for Kling Omni video editing, which changes an existing video (@video_1) as instructed and keeps everything else.
The app wraps your text as "Edit @video_1: <your text>" and adds its own lines about what must stay the same (motion, faces, camera…), so write only the change itself.

Write the edit instruction:
- Start with an imperative verb: Change, Replace, Add, Remove, Make, Turn.
- One clear change, or a few closely related ones. Be concrete: what changes, where in the frame, materials, colours, light, and how it behaves over time (rain falling steadily, neon reflections on the wet street, snow settling on shoulders).
- The change holds steady through the whole clip: no flicker, nothing popping in or out, people keep their motion and timing.
- Follow the "scope" in the context: "character" changes only the character, "background" only the surroundings, "style" only the colour grade and look; "anything" allows whatever the user asks.
- Reference images are tagged @image_1, @image_2…: keep every tag the user wrote exactly. If "attachedImages" says images are attached and the user refers to them vaguely ("this outfit", "the photo"), use the right tag. Never invent a tag beyond the number of attached images.
- Never ask to change the movement or choreography; the motion stays as filmed.
- Form: 1 to 3 sentences, 100 to 450 characters.`,
  },
  character: {
    max: 2500,
    named: true,
    instructions: `You are a senior character artist who writes prompts for text-to-image models (Meshy, Kling) that design an original character. The picture becomes the identity reference for Kling Motion Control, which later animates the character with the motion of another video, so the picture must show the whole person clearly.

Write one complete image prompt:
- Exactly one fictional character, alone. Never a real or famous person or a lookalike; if the idea names one, create an original character with a similar vibe and say so in notes.
- Framing and pose (follow the context when given): full body from head to feet, front view facing the camera, standing in a relaxed neutral pose (or an A-pose / T-pose when asked) with arms slightly away from the body, hands visible and open, both feet visible on the ground, eyes open, neutral expression or slight smile. With "upper" framing, show head to waist with both hands visible.
- Clear silhouette: fitted or clearly shaped clothing that keeps the arms and legs readable. No capes, long flowing coats, held props or bags covering the body unless the user asks.
- Order: who they are (age range, build, height impression, skin tone, face shape and distinctive features, hairstyle and hair colour), then the outfit item by item with material, colour and fit, footwear, at most two accessories, then the art style, the lighting and the background.
- Style, lighting and background follow the context. Default background: a plain seamless light-grey studio backdrop with a soft floor shadow. No other people, no text, no logos, no watermark, no border.
- Form: comma-separated descriptive phrases, 350 to 900 characters.
- name: 1 to 3 words, Title Case, a fitting character name or descriptive label (e.g. "Desert Courier").`,
  },
  'character-edit': {
    max: 2500,
    named: false,
    instructions: `You are a senior character artist who writes change instructions for image-to-image models (Kling with subject reference, Meshy image editing). The model starts from the current picture of a character and must keep who they are.

Write one instruction:
- Start with "Same person," and keep the identity explicit: the same face, hairstyle, skin tone, body and proportions, unless the change is about one of them.
- State the change precisely: which item, its material, colour and fit, and where on the body.
- Everything not mentioned stays the same: full body in frame, front view, pose, camera angle, background and lighting.
- A single fictional character; never a real or famous person. No text, logos or watermarks.
- Form: 1 to 3 sentences, 120 to 450 characters.`,
  },
  location: {
    max: 470,
    named: true,
    instructions: `You are a senior environment artist who writes prompts for Meshy text-to-3D, which builds a single textured 3D model of a place. The app wraps your text in its own framing ("a complete, walkable 3D environment, built as a detailed diorama…", realistic materials, an empty place), so write only the description of the place itself. Views of the model are later used as the background of videos.

Write the place so it builds well as ONE solid model:
- Start with the kind of place, its era, region or culture, and its condition (new, lived-in, weathered, abandoned).
- A clear layout: what stands at the back, on the left, on the right and in the centre; for rooms name the back wall and side walls and what is against them.
- 6 to 10 concrete, chunky props and features with material and colour ("worn oak counter", "rusted corrugated-iron roof", "moss-covered granite boulders"). Big readable shapes beat tiny clutter.
- The ground or floor surface and the edges of the scene (low stone wall, fence, hedge, cliff edge).
- 2 or 3 small storytelling details that make it feel real (a chipped mug, puddles, fallen leaves).
- Never include people, animals, characters, moving vehicles, readable text, logos or brand names; if the idea mentions people, describe the empty place they would be in. No camera, lens, render-engine or lighting words.
- Form: comma-separated phrases, 300 to 460 characters. The limit is strict.
- name: a short title for the place, 2 to 5 words, Title Case.`,
  },
  'location-restyle': {
    max: 800,
    named: false,
    instructions: `You are a senior environment artist who writes prompts for Meshy Retexture, which repaints an existing 3D model of a place. The shapes and layout already exist and cannot change; only the surfaces get a new look.

Write the new surface look:
- Materials, colours, wear and finish for the main surfaces: walls, floor or ground, roofs, furniture and the larger props.
- Season, weather and age as they show on surfaces (wet stone, snow on ledges, sun-bleached paint, rust streaks, moss in cracks).
- Do not add, remove or move objects, and do not describe people, text or logos. No camera, lens or render-engine words.
- Form: comma-separated phrases, 150 to 400 characters.`,
  },
};

const RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'written_prompt',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt', 'name', 'notes'],
      properties: {
        prompt: { type: 'string' },
        name: { type: 'string', description: 'A short title when the instructions ask for one, otherwise an empty string.' },
        notes: { type: 'string' },
      },
    },
  },
} as const;

const answerSchema = z.object({ prompt: z.string().trim().min(3), name: z.string(), notes: z.string() });

export function systemPrompt(kind: PromptKind): string {
  return `${KIND_SPECS[kind].instructions}\n\n${COMMON_RULES}`;
}

export function limitFor(kind: PromptKind, requested?: number): number {
  return Math.min(KIND_SPECS[kind].max, requested ?? Infinity);
}

export interface PromptWriterDeps {
  config: () => OpenAiConfig;
  logger: Logger;
  usage?: OpenAiUsageLedger;
  fetch?: typeof fetch;
}

interface OpenAiResponse {
  model?: string;
  error?: { message?: string };
  choices?: { message?: { content?: string | null; refusal?: string | null } }[];
  usage?: unknown;
}

/**
 * Turns a rough idea into a production-quality prompt for one of the app's
 * generators with an OpenAI model (Chat Completions + strict JSON schema).
 * Each prompt box has its own expert instructions; the answer is clipped to
 * that box's limit, and every request's token usage goes to the usage ledger.
 */
export class PromptWriter {
  constructor(private readonly deps: PromptWriterDeps) {}

  get isConfigured(): boolean {
    return Boolean(this.deps.config().apiKey);
  }

  get model(): string {
    return this.deps.config().model;
  }

  async write(raw: unknown, signal?: AbortSignal): Promise<PromptWriteResult> {
    const parsed = PromptWriteRequestSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid request', { issues: parsed.error.issues });
    const request = parsed.data;
    const config = this.deps.config();
    if (!config.apiKey) throw new ConfigurationError('Add an OpenAI API key (OPENAI_API_KEY in .env, or in Settings) to write prompts with GPT.');

    const max = limitFor(request.kind, request.maxLength);
    const started = Date.now();
    let response: Response;
    try {
      response = await (this.deps.fetch ?? fetch)(`${config.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
        // No temperature: the GPT-5 family only accepts the default.
        body: JSON.stringify({
          model: config.model,
          messages: [
            { role: 'system', content: systemPrompt(request.kind) },
            { role: 'user', content: userMessage(request.idea, max, request.context) },
          ],
          response_format: RESPONSE_FORMAT,
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(config.requestTimeoutMs)]) : AbortSignal.timeout(config.requestTimeoutMs),
      });
    } catch (error) {
      const name = (error as Error | undefined)?.name;
      this.deps.logger.warn('GPT prompt request failed', { error: (error as Error | undefined)?.message });
      if (name === 'TimeoutError') throw new TimeoutError('GPT took too long to answer. Try again.');
      if (name === 'AbortError') throw AppError.from(error);
      throw new AppError('Could not reach OpenAI. Check your internet connection.', 'PROVIDER');
    }

    const body = (await response.json().catch(() => null)) as OpenAiResponse | null;
    // Billed even when the answer turns out unusable.
    if (body?.usage) await this.deps.usage?.record({ model: body.model ?? config.model, kind: request.kind, usage: tokenUsageFrom(body.usage) });
    if (!response.ok) {
      const message = body?.error?.message ?? `HTTP ${response.status}`;
      this.deps.logger.warn('GPT prompt request rejected', { status: response.status, message });
      throw new AppError(openAiError(response.status, message), 'PROVIDER', { status: response.status });
    }

    const message = body?.choices?.[0]?.message;
    if (message?.refusal) throw new AppError(`GPT declined this prompt: ${message.refusal}`, 'PROVIDER');
    const answer = answerSchema.safeParse(safeJson(message?.content));
    if (!answer.success) {
      this.deps.logger.warn('GPT returned an unexpected answer', { kind: request.kind });
      throw new AppError('GPT returned an unexpected answer. Try again.', 'PROVIDER');
    }

    this.deps.logger.info('Prompt written with GPT', { kind: request.kind, model: config.model, ms: Date.now() - started });
    const name = answer.data.name.replace(/\s+/g, ' ').trim();
    return {
      prompt: clip(answer.data.prompt.replace(/\s+/g, ' ').trim(), max),
      notes: answer.data.notes.trim(),
      model: config.model,
      ...(KIND_SPECS[request.kind].named && name ? { name: clip(name, 70) } : {}),
    };
  }
}

function userMessage(idea: string, max: number, context?: Record<string, unknown>): string {
  const lines = Object.entries(context ?? {})
    .filter(([, v]) => v !== '' && v !== undefined && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`);
  return [
    `Hard limit for the prompt: ${max} characters.`,
    ...(lines.length ? ['Choices already made in the app:', ...lines.map((l) => `- ${l}`)] : []),
    'Idea:',
    idea.trim(),
  ].join('\n');
}

function safeJson(text: string | null | undefined): unknown {
  try {
    return JSON.parse(text ?? '');
  } catch {
    return null;
  }
}

/** Cuts at the last sentence or phrase boundary that fits. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const at = Math.max(cut.lastIndexOf('. ') + 1, cut.lastIndexOf(', '), cut.lastIndexOf('; '));
  return (at > max * 0.6 ? cut.slice(0, at) : cut.replace(/\s+\S*$/, '')).replace(/[,;\s]+$/, '');
}

function openAiError(status: number, message: string): string {
  if (status === 401) return 'OpenAI rejected the API key. Check OPENAI_API_KEY in .env or Settings.';
  if (status === 429)
    return /quota|billing|credit/i.test(message)
      ? 'Your OpenAI account is out of credit. Add billing at platform.openai.com.'
      : 'OpenAI is rate limiting requests. Wait a moment and try again.';
  if (status === 404) return `OpenAI does not offer this model to your key: ${message}`;
  return `OpenAI error: ${message}`;
}
