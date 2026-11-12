import type { JobLocation } from '../domain/job/types.js';

/** "a, b and c" */
export function listJoin(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** Prompt space a location's own words may use, so the whole prompt stays within Kling's limit. */
const MAX_DESCRIPTION = 300;
const MAX_KEEP = 300;

function about(location: JobLocation): string {
  const d = location.description.trim().replace(/[.\s]+$/, '');
  return d.length > MAX_DESCRIPTION ? `${d.slice(0, MAX_DESCRIPTION).replace(/\s+\S*$/, '')}…` : d;
}

function keepList(location: JobLocation): string {
  const kept: string[] = [];
  for (const k of location.keep) {
    if (kept.join(', ').length + k.length > MAX_KEEP) break;
    kept.push(k);
  }
  return listJoin(kept);
}

/**
 * Prompt text that keeps a 3D location the same everywhere it is used: the
 * place is described by its rendered views (one model, so every angle agrees),
 * its lighting and the things the user listed as must-not-change.
 */
export const LocationPrompt = {
  /** Lines for a Kling Omni edit; `tags` are the `@image_N` that hold the location's views. */
  forEdit(location: JobLocation, tags: string[]): string[] {
    if (!tags.length) return [];
    const views = tags.length > 1 ? `${listJoin(tags)} (the same place from different angles)` : tags[0]!;
    const what = about(location) ? ` — ${about(location)}` : '';
    const keep = location.keep.length ? ` Keep ${keepList(location)} exactly as shown.` : '';
    return [
      `Set @video_1 in the location shown in ${views}${what}. Rebuild the background and surroundings as this exact place: the same layout, walls, floor or ground, props, objects, materials and colours, and the same lighting: ${location.lighting}.${keep}`,
      'The location stays identical and stable for the whole video: nothing in it appears, disappears, moves or changes between frames. Match the camera position, angle and movement of @video_1, and light the people with the location’s light so they belong in it.',
    ];
  },

  /** Meshy image-to-image prompt: image 1 = character, image 2 = location view, image 3 = the video's first frame. */
  forScene(location: JobLocation, userPrompt?: string): string {
    const keep = location.keep.length ? ` Keep ${keepList(location)} exactly as in image 2.` : '';
    const lines = [
      'Image 1 shows a character. Image 2 is a view of a place. Image 3 is the first frame of a video.',
      `Create a photorealistic photo set in the place from image 2${about(location) ? ` (${about(location)})` : ''}, from the same camera angle: the same layout, walls, floor, props, objects, materials and colours, lit by ${location.lighting}.${keep}`,
      'Put the character from image 1 into it, with the same pose, position in the frame, size and facial expression as the person in image 3. Ignore the background of images 1 and 3.',
      'The character keeps their own identity from image 1: face, hair, skin tone, body shape and clothing, lit to match the place.',
      'One main person, no text, no borders.',
    ];
    if (userPrompt?.trim()) lines.push(`Additional details: ${userPrompt.trim()}`);
    return lines.join(' ');
  },

  /** Appended to the Kling Motion Control prompt so the background holds still. */
  forMotion(location: JobLocation): string {
    const keep = location.keep.length ? `, especially ${keepList(location)}` : '';
    return `The background is a fixed location: keep every part of it exactly as in the reference image${keep}, with the same lighting (${location.lighting}), unchanged in every frame.`;
  },
};
