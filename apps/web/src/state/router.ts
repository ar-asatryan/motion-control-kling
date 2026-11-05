import { useSyncExternalStore } from 'react';

export type Route =
  | { name: 'studio' }
  | { name: 'jobs' }
  | { name: 'job'; id: string }
  | { name: 'characters' }
  | { name: 'settings' };

/** Hash-based router — works identically from a web server and from Electron. */
export function parseRoute(hash: string): Route {
  const [, first, second] = hash.replace(/^#/, '').split('/');
  switch (first) {
    case 'jobs':
      return second ? { name: 'job', id: second } : { name: 'jobs' };
    case 'characters':
      return { name: 'characters' };
    case 'settings':
      return { name: 'settings' };
    default:
      return { name: 'studio' };
  }
}

export function href(route: Route): string {
  return route.name === 'job' ? `#/jobs/${route.id}` : `#/${route.name}`;
}

export function navigate(route: Route): void {
  window.location.hash = href(route);
}

const subscribe = (cb: () => void): (() => void) => {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
};

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  return parseRoute(hash);
}
