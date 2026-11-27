// Must stay the first import: fills in crypto.randomUUID before any module uses it.
import './lib/polyfills';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { ErrorBoundary } from './components/ErrorBoundary';
import App from './App';
import { initApiBase } from './lib/api';
import { initAnalytics } from './lib/analytics';
import './index.css';
import './styles/corpo-theme.css';

function applyTheme() {
  // Tema corpo (fork de Javi): activo salvo que se desactive a mano.
  try {
    if (localStorage.getItem('jarvis-corpo') !== 'off') {
      document.documentElement.classList.add('corpo', 'dark');
      return;
    }
  } catch { /* storage unavailable */ }
  try {
    const raw = localStorage.getItem('openjarvis-settings');
    const settings = raw ? JSON.parse(raw) : {};
    const theme = settings.theme || 'system';
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
      document.documentElement.classList.remove('light');
    } else if (theme === 'light') {
      document.documentElement.classList.add('light');
      document.documentElement.classList.remove('dark');
    }
  } catch { /* use system default */ }
}

applyTheme();

// Fork de Javi: en la app de escritorio, borrar service workers y cachés de
// versiones anteriores para que tras actualizar se vea siempre la nueva.
async function clearStaleDesktopCache() {
  if (!('__TAURI_INTERNALS__' in window)) return;
  try {
    const regs = (await navigator.serviceWorker?.getRegistrations()) ?? [];
    await Promise.all(regs.map((r) => r.unregister()));
    const keys = (await globalThis.caches?.keys()) ?? [];
    await Promise.all(keys.map((k) => caches.delete(k)));
    if (regs.length > 0 && !sessionStorage.getItem('artemisa-cache-cleared')) {
      sessionStorage.setItem('artemisa-cache-cleared', '1');
      window.location.reload();
    }
  } catch { /* nothing to clean */ }
}

void clearStaleDesktopCache();

// Fetch the API base URL from the Tauri backend before rendering.
// This ensures JARVIS_PORT is defined in one place (the Rust backend).
// In non-Tauri environments this is a no-op.
initApiBase().finally(() => {
  // Kick off analytics init in the background — it's never awaited so
  // a slow/failed identity fetch never delays UI render.
  void initAnalytics();

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </ErrorBoundary>
    </StrictMode>,
  );
});
