/**
 * Turns the character creator's choices into one image prompt. The defaults
 * produce what Motion Control needs most: one person, whole body visible,
 * neutral pose, uncluttered background.
 */

export type Style = 'photoreal' | 'cinematic' | 'anime' | '3d' | 'illustration';
export type Framing = 'full' | 'upper';
export type Pose = 'standing' | 'a-pose' | 'free';
export type Backdrop = 'studio' | 'outdoor' | 'prompt';
export type Lighting = 'soft' | 'daylight' | 'dramatic';

export interface PromptChoices {
  subject: string;
  outfit: string;
  style: Style;
  framing: Framing;
  pose: Pose;
  backdrop: Backdrop;
  lighting: Lighting;
}

export const DEFAULT_CHOICES: PromptChoices = {
  subject: '',
  outfit: '',
  style: 'photoreal',
  framing: 'full',
  pose: 'standing',
  backdrop: 'studio',
  lighting: 'soft',
};

export const OPTIONS = {
  style: [
    { value: 'photoreal', label: 'Photoreal', text: 'photorealistic photo, natural skin texture, sharp focus, 85mm lens' },
    { value: 'cinematic', label: 'Cinematic', text: 'cinematic film still, shallow depth of field, rich color grade' },
    { value: 'anime', label: 'Anime', text: 'anime style character art, clean line art, cel shading' },
    { value: '3d', label: '3D', text: 'stylized 3D character render, Pixar-like, subsurface scattering' },
    { value: 'illustration', label: 'Illustration', text: 'detailed digital illustration, painterly' },
  ],
  framing: [
    { value: 'full', label: 'Full body', text: 'full-body shot of {who}, head to toe in frame, feet visible', hint: 'Best for dance and full-body motion' },
    { value: 'upper', label: 'Upper body', text: 'upper-body shot of {who} from the waist up, head and both arms visible', hint: 'For talking or upper-body videos' },
  ],
  pose: [
    { value: 'standing', label: 'Standing', text: 'standing upright facing the camera, relaxed neutral pose, arms at the sides' },
    { value: 'a-pose', label: 'A-pose', text: 'A-pose, facing the camera, arms slightly away from the body' },
    { value: 'free', label: 'Free', text: '' },
  ],
  backdrop: [
    { value: 'studio', label: 'Plain studio', text: 'plain light-grey studio backdrop' },
    { value: 'outdoor', label: 'Outdoor', text: 'simple uncluttered outdoor background' },
    { value: 'prompt', label: 'As described', text: '' },
  ],
  lighting: [
    { value: 'soft', label: 'Soft', text: 'soft even studio lighting' },
    { value: 'daylight', label: 'Daylight', text: 'natural daylight' },
    { value: 'dramatic', label: 'Dramatic', text: 'dramatic rim lighting' },
  ],
} as const satisfies Record<string, ReadonlyArray<{ value: string; label: string; text: string; hint?: string }>>;

/** Starter ideas: fictional people only. */
export const IDEAS: ReadonlyArray<{ label: string; subject: string; outfit: string }> = [
  { label: 'Street dancer', subject: 'a young woman in her twenties, athletic build, curly dark hair in a high ponytail', outfit: 'oversized cropped hoodie, cargo pants, white high-top sneakers' },
  { label: 'Astronaut', subject: 'an astronaut of average build, helmet visor up showing a friendly face', outfit: 'a white spacesuit with orange details and mission patches' },
  { label: 'Fantasy knight', subject: 'a tall knight with short silver hair and a scar across one eyebrow', outfit: 'engraved steel plate armor, dark blue cape' },
  { label: 'Business casual', subject: 'a man in his forties with a trimmed beard and glasses, medium build', outfit: 'navy blazer over a white shirt, chinos, brown leather shoes' },
  { label: 'Cyberpunk', subject: 'a woman with an asymmetric neon-pink bob haircut and subtle face tattoos', outfit: 'black techwear jacket with glowing cyan seams, utility straps, combat boots' },
  { label: 'Grandpa', subject: 'a cheerful grandfather in his seventies, white hair, slim', outfit: 'knitted cardigan, corduroy trousers, slippers' },
];

/** Things that commonly make Motion Control reject or garble a character. */
export const DEFAULT_NEGATIVE = 'multiple people, cropped head, cut-off feet, extra limbs, deformed hands, blurry, text, watermark, logo';

export function buildPrompt(c: PromptChoices): string {
  const pick = <K extends keyof typeof OPTIONS>(key: K, value: string) => OPTIONS[key].find((o) => o.value === value)?.text ?? '';
  const who = c.subject.trim() || 'a person';
  const wearing = c.outfit.trim() ? `wearing ${c.outfit.trim()}` : '';
  const parts = [
    pick('framing', c.framing).replace('{who}', who),
    wearing,
    pick('pose', c.pose),
    pick('backdrop', c.backdrop),
    pick('lighting', c.lighting),
    pick('style', c.style),
    'single person, the only subject in the image',
  ];
  return parts.filter(Boolean).join(', ');
}
