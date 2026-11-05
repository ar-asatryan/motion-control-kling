import { useEffect } from 'react';
import { Icon } from './components/ui';
import { desktop } from './desktop';
import { CharactersPage } from './pages/CharactersPage';
import { JobDetailPage } from './pages/JobDetailPage';
import { JobsPage } from './pages/JobsPage';
import { SettingsPage } from './pages/SettingsPage';
import { StudioPage } from './pages/StudioPage';
import { store, useAppStore } from './state/AppStore';
import { useRoute, type Route } from './state/router';

const NAV: Array<{ route: Route['name']; label: string; icon: React.ReactNode }> = [
  { route: 'studio', label: 'Studio', icon: Icon.studio },
  { route: 'jobs', label: 'Jobs', icon: Icon.jobs },
  { route: 'characters', label: 'Characters', icon: Icon.characters },
  { route: 'settings', label: 'Settings', icon: Icon.settings },
];

export function App() {
  const route = useRoute();
  const connection = useAppStore((s) => s.connection);
  const jobs = useAppStore((s) => s.jobs);
  const activeJobs = jobs.filter((j) => !['succeeded', 'failed', 'cancelled'].includes(j.status)).length;

  useEffect(() => store.connect(), []);

  const section = route.name === 'job' ? 'jobs' : route.name;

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
          {NAV.map((item) => (
            <li key={item.route}>
              <a className={`nav__link ${section === item.route ? 'is-active' : ''}`} href={`#/${item.route}`}>
                {item.icon}
                <span>{item.label}</span>
                {item.route === 'jobs' && activeJobs > 0 && <span className="nav__count">{activeJobs}</span>}
              </a>
            </li>
          ))}
        </ul>
        <div className={`connection connection--${connection}`}>
          <span className="connection__dot" />
          {connection === 'online' ? 'Engine connected' : connection === 'connecting' ? 'Connecting…' : 'Engine offline'}
        </div>
      </nav>
      <main className="content">
        {route.name === 'studio' && <StudioPage />}
        {route.name === 'jobs' && <JobsPage />}
        {route.name === 'job' && <JobDetailPage id={route.id} />}
        {route.name === 'characters' && <CharactersPage />}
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
