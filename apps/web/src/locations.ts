import type { LightingPreset, LocationLighting, LocationSnapshot, LocationView } from '@vmc/core';

/** Mirrors LIGHTING_PRESETS in core (the web bundle only imports core's types). */
export const LIGHTING_PRESETS: Record<LightingPreset, { label: string; values: Omit<LocationLighting, 'preset'>; sky: number; ground: number; background: number; ambient: number }> = {
  daylight: { label: 'Daylight', values: { azimuth: 35, elevation: 55, intensity: 1.6, warmth: 0.05, exposure: 1 }, sky: 0xcfe4ff, ground: 0x6b5d4b, background: 0xbcd6ef, ambient: 1 },
  golden: { label: 'Golden hour', values: { azimuth: 70, elevation: 12, intensity: 1.8, warmth: 0.85, exposure: 1.05 }, sky: 0xffd6a3, ground: 0x5a4030, background: 0xf0c08e, ambient: 0.7 },
  overcast: { label: 'Overcast', values: { azimuth: 20, elevation: 70, intensity: 0.6, warmth: -0.15, exposure: 1.1 }, sky: 0xdfe4ea, ground: 0x6c6c6c, background: 0xc9ced4, ambient: 1.15 },
  night: { label: 'Night', values: { azimuth: -40, elevation: 35, intensity: 0.35, warmth: -0.7, exposure: 0.75 }, sky: 0x2a3a66, ground: 0x0d0d14, background: 0x0e1424, ambient: 0.25 },
  studio: { label: 'Studio', values: { azimuth: 30, elevation: 40, intensity: 1.2, warmth: 0, exposure: 1 }, sky: 0xffffff, ground: 0x55575c, background: 0x2a2d34, ambient: 0.9 },
  interior: { label: 'Interior', values: { azimuth: -25, elevation: 60, intensity: 1, warmth: 0.45, exposure: 0.95 }, sky: 0xffe2bd, ground: 0x4a3b2e, background: 0x3a3029, ambient: 0.6 },
};

export const PRESET_ORDER: LightingPreset[] = ['studio', 'daylight', 'golden', 'overcast', 'interior', 'night'];

/** Identifies a lighting setup; views rendered under another key are out of date. */
export function lightingKey(l: LocationLighting): string {
  const r = (n: number) => Math.round(n * 100) / 100;
  return [l.preset, r(l.azimuth), r(l.elevation), r(l.intensity), r(l.warmth), r(l.exposure)].join('|');
}

/** Mirrors describeLighting in core: how prompts describe the light. */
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
  const a = ((l.azimuth % 360) + 540) % 360 - 180;
  const side = Math.abs(a) < 30 ? 'from the front' : Math.abs(a) > 150 ? 'from behind' : a > 0 ? `from the ${Math.abs(a) > 110 ? 'back ' : ''}right` : `from the ${Math.abs(a) > 110 ? 'back ' : ''}left`;
  const height = l.elevation < 20 ? 'low, casting long shadows' : l.elevation > 60 ? 'from high above' : 'at a medium height';
  const strength = l.intensity < 0.5 ? 'faint' : l.intensity > 1.5 ? 'strong' : 'moderate';
  return `${base[l.preset]}, ${tone} in colour, with a ${strength} key light coming ${side}, ${height}`;
}

/** Why a view no longer shows the location as it is: another model version, or other light. */
export function viewStaleness(location: LocationSnapshot, view: LocationView): 'model' | 'light' | undefined {
  if ((view.modelVersion ?? 1) !== (location.modelVersion ?? 1)) return 'model';
  if (view.lightingKey !== lightingKey(location.lighting)) return 'light';
  return undefined;
}

export function isViewStale(location: LocationSnapshot, view: LocationView): boolean {
  return viewStaleness(location, view) !== undefined;
}

/** Views in the order jobs use them: the main one first. */
export function orderedViews(location: LocationSnapshot): LocationView[] {
  return [...location.views].sort((a, b) => Number(b.id === location.primaryViewId) - Number(a.id === location.primaryViewId) || a.createdAt - b.createdAt);
}

export type ViewAspect = '16:9' | '9:16' | '1:1' | '4:3' | '3:4';
export const VIEW_ASPECTS: Record<ViewAspect, number> = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1, '4:3': 4 / 3, '3:4': 3 / 4 };
/** Longest side of a captured view, in pixels. */
export const VIEW_LONG_SIDE = 1536;

export const KEEP_SUGGESTIONS = ['walls', 'floor', 'goods on the shelves', 'stones', 'furniture', 'light fixtures', 'doors and windows', 'signs', 'plants', 'props on the tables'];

export const LOCATION_IDEAS = [
  { label: 'Old market shop', text: 'a cosy old-town grocery shop: wooden shelves full of jars, bread and fruit crates, stone walls, a wooden counter with a brass scale, hanging lamps' },
  { label: 'Stone cellar', text: 'a vaulted medieval stone wine cellar with rough stone walls, oak barrels along the sides, a long wooden table and candles in iron holders' },
  { label: 'Loft studio', text: 'an industrial loft studio with exposed brick walls, large steel-framed windows, a concrete floor, a leather sofa, plants and a rug' },
  { label: 'Desert canyon', text: 'a narrow red sandstone canyon with layered rock walls, scattered boulders, sand on the ground and dry desert shrubs' },
];

export const SOURCE_LABEL: Record<LocationSnapshot['source'], string> = { text: 'Meshy · from text', image: 'Meshy · from photos', import: 'Imported .glb' };
