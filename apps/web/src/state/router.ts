import { useSyncExternalStore } from 'react';

/** A video-editor tool to open the editor on. */
export type CutTool = 'trim' | 'speed' | 'text' | 'music' | 'filters' | 'adjust' | 'frame' | 'fade';
const CUT_TOOLS: CutTool[] = ['trim', 'speed', 'text', 'music', 'filters', 'adjust', 'frame', 'fade'];

export type Route =
  | { name: 'studio' }
  | { name: 'jobs' }
  | { name: 'job'; id: string }
  /** The video editor, opened on a finished job. */
  | { name: 'cut'; id: string; tool?: CutTool }
  | { name: 'characters' }
  | { name: 'character'; id: string }
  | { name: 'locations' }
  | { name: 'location'; id: string }
  /** A job opened from a 3D location: same page as `job`, but it stays in the 3D Locations section. */
  | { name: 'location-job'; locationId: string; jobId: string }
  | { name: 'settings' };

/** Hash-based router — works identically from a web server and from Electron. */
export function parseRoute(hash: string): Route {
  const [, first, second, third, fourth] = hash.replace(/^#/, '').split('/');
  switch (first) {
    case 'jobs':
      if (second && third === 'cut') return { name: 'cut', id: second, ...(CUT_TOOLS.includes(fourth as CutTool) ? { tool: fourth as CutTool } : {}) };
      return second ? { name: 'job', id: second } : { name: 'jobs' };
    case 'characters':
      return second ? { name: 'character', id: second } : { name: 'characters' };
    case 'locations':
      if (second && third === 'jobs' && fourth) return { name: 'location-job', locationId: second, jobId: fourth };
      return second ? { name: 'location', id: second } : { name: 'locations' };
    case 'settings':
      return { name: 'settings' };
    default:
      return { name: 'studio' };
  }
}

export function href(route: Route): string {
  if (route.name === 'job') return `#/jobs/${route.id}`;
  if (route.name === 'cut') return `#/jobs/${route.id}/cut${route.tool ? `/${route.tool}` : ''}`;
  if (route.name === 'location') return `#/locations/${route.id}`;
  if (route.name === 'character') return `#/characters/${route.id}`;
  if (route.name === 'location-job') return `#/locations/${route.locationId}/jobs/${route.jobId}`;
  return `#/${route.name}`;
}

export function navigate(route: Route): void {
  window.location.hash = href(route);
}

/** The sidebar section a route belongs to. */
export function sectionOf(route: Route): Route['name'] {
  if (route.name === 'job' || route.name === 'cut') return 'jobs';
  if (route.name === 'character') return 'characters';
  if (route.name === 'location' || route.name === 'location-job') return 'locations';
  return route.name;
}

/** Where a job opens: inside the 3D Locations section when the user is working there. */
export function jobRoute(jobId: string, locationId?: string): Route {
  const current = parseRoute(window.location.hash);
  const inLocations = sectionOf(current) === 'locations';
  const context = locationId ?? (current.name === 'location' ? current.id : current.name === 'location-job' ? current.locationId : undefined);
  return inLocations && context ? { name: 'location-job', locationId: context, jobId } : { name: 'job', id: jobId };
}

export function navigateToJob(jobId: string, locationId?: string): void {
  navigate(jobRoute(jobId, locationId));
}

/**
 * The last page visited in each section, so the sidebar takes the user back to
 * the work they left (e.g. a location page) instead of the section's start.
 */
const lastInSection = new Map<Route['name'], string>();

export function rememberRoute(route: Route): void {
  lastInSection.set(sectionOf(route), href(route));
}

export function forgetRoute(section: Route['name']): void {
  lastInSection.delete(section);
}

/** The sidebar link for a section: back to where the user was, or the start when they are already there. */
export function sectionHref(section: Route['name'], current: Route): string {
  if (sectionOf(current) === section) return `#/${section}`;
  return lastInSection.get(section) ?? `#/${section}`;
}

const subscribe = (cb: () => void): (() => void) => {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
};

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  return parseRoute(hash);
}
