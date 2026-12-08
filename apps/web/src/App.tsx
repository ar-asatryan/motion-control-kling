import { CutEditorPage } from './pages/CutEditorPage';
import { Suspense, lazy, useEffect } from 'react';
import { CreditsMeter } from './components/CreditsMeter';
import { Icon, Spinner } from './components/ui';
import { desktop } from './desktop';
import { CharacterDetailPage } from './pages/CharacterDetailPage';
import { CharactersPage } from './pages/CharactersPage';
import { JobDetailPage } from './pages/JobDetailPage';
import { JobsPage } from './pages/JobsPage';
import { LocationsPage } from './pages/LocationsPage';
import { SettingsPage } from './pages/SettingsPage';
import { StudioPage } from './pages/StudioPage';
import { store, useAppStore } from './state/AppStore';

// The 3D viewer (three.js) is large; load it only when a location is opened.
const LocationDetailPage = lazy(() => import('./pages/LocationDetailPage').then((m) => ({ default: m.LocationDetailPage })));
import { rememberRoute, sectionHref, sectionOf, useRoute, type Route } from './state/router';
import { useScrollMemory } from './state/scroll';

type NavItem = { route: Route['name']; label: string; icon: React.ReactNode };

/** Sidebar sections, separated by a line. */
const NAV: NavItem[][] = [
  [
    { route: 'studio', label: 'Studio', icon: Icon.studio },
    { route: 'jobs', label: 'Jobs', icon: Icon.jobs },
    { route: 'characters', label: 'Characters', icon: Icon.characters },
  ],
  [{ route: 'locations', label: '3D Locations', icon: Icon.cube }],
  [{ route: 'settings', label: 'Settings', icon: Icon.settings }],
];

export function App() {
  const route = useRoute();
  const connection = useAppStore((s) => s.connection);
  const jobs = useAppStore((s) => s.jobs);
  const activeJobs = jobs.filter((j) => !['succeeded', 'failed', 'cancelled'].includes(j.status)).length;

  useEffect(() => store.connect(), []);
  useEffect(() => rememberRoute(route), [route.name, 'id' in route ? route.id : '', 'jobId' in route ? route.jobId : '']); // eslint-disable-line react-hooks/exhaustive-deps
  useScrollMemory(sectionOf(route) === 'locations');

  const section = sectionOf(route);
  // Locations being built, plus videos running in a location.
  const locationWork = useAppStore(
    (s) => s.locations.filter((l) => l.status === 'generating').length + s.jobs.filter((j) => j.input.location && !['succeeded', 'failed', 'cancelled'].includes(j.status)).length,
  );

  return (
    <div className={`shell ${desktop ? 'shell--desktop' : ''}`}>
      <nav className="sidebar">
        <div className="brand">
          <span className="brand__logo">{Icon.studio}</span>
          <span className="brand__name">
            Motion Control
            <small>Studio</small>
          </span>
        </div>
        <ul className="nav">
          {NAV.map((group, g) => [
            g > 0 && <li key={`divider-${g}`} className="nav__divider" role="separator" />,
            ...group.map((item) => (
              <li key={item.route}>
                <a className={`nav__link ${section === item.route ? 'is-active' : ''}`} href={item.route === 'locations' ? sectionHref('locations', route) : `#/${item.route}`}>
                  {item.icon}
                  <span>{item.label}</span>
                  {item.route === 'jobs' && activeJobs > 0 && <span className="nav__count">{activeJobs}</span>}
                  {item.route === 'locations' && locationWork > 0 && <span className="nav__count" title="Locations being built and videos running in a location">{locationWork}</span>}
                </a>
              </li>
            )),
          ])}
        </ul>
        <div className={`connection connection--${connection}`}>
          <span className="connection__dot" />
          {connection === 'online' ? 'Engine connected' : connection === 'connecting' ? 'Connecting…' : 'Engine offline'}
        </div>
      </nav>
      <main className="content">
        <header className="topbar">
          <CreditsMeter />
        </header>
        {route.name === 'studio' && <StudioPage />}
        {route.name === 'jobs' && <JobsPage />}
        {route.name === 'job' && <JobDetailPage key={route.id} id={route.id} />}
        {route.name === 'cut' && <CutEditorPage key={route.id} id={route.id} tool={route.tool} />}
        {route.name === 'characters' && <CharactersPage />}
        {route.name === 'character' && <CharacterDetailPage key={route.id} id={route.id} />}
        {route.name === 'locations' && <LocationsPage />}
        {route.name === 'location' && (
          <Suspense fallback={<div className="page"><Spinner /></div>}>
            <LocationDetailPage id={route.id} />
          </Suspense>
        )}
        {route.name === 'location-job' && <JobDetailPage key={route.jobId} id={route.jobId} locationId={route.locationId} />}
        {route.name === 'settings' && <SettingsPage />}
      </main>
      <Toasts />
    </div>
  );
}

function Toasts() {
  const toasts = useAppStore((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast--${t.kind}`} onClick={() => store.dismissToast(t.id)}>
          {t.message}
        </div>
      ))}
    </div>
  );
}
