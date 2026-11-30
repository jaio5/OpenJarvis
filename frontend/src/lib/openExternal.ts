// Fork de Javi: único punto para abrir enlaces externos en el navegador del
// sistema.
//
// En la app de escritorio (Tauri 2 + WebView2) `window.open(url, '_blank')`
// NO abre nada: wry descarta la petición de ventana nueva si la app no
// registra un `on_new_window`, así que el flujo OAuth se quedaba esperando un
// navegador que nunca aparecía. Aquí se usa el plugin shell (`shell:allow-open`
// con el scope restringido a http/https en tauri.conf.json) y, fuera de Tauri,
// `window.open` normal.

import { isTauri } from './api';

/** Solo se abren URLs http(s) absolutas; nada de file:, javascript:, etc. */
export function isExternalHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Abre `url` en el navegador del sistema. Devuelve `false` si no se pudo
 * (URL no válida o el plugin falló) para que la UI ofrezca copiar el enlace.
 */
export async function openExternal(url: string): Promise<boolean> {
  if (!isExternalHttpUrl(url)) return false;
  if (isTauri()) {
    try {
      const { open } = await import('@tauri-apps/plugin-shell');
      await open(url);
      return true;
    } catch (err) {
      console.warn('No se pudo abrir el navegador del sistema', err);
      return false;
    }
  }
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  } catch {
    return false;
  }
}

/**
 * `onClick` para `<a href target="_blank">`: abre con `openExternal` y evita
 * la navegación por defecto. El `href` se mantiene para copiarlo con el botón
 * derecho y por accesibilidad.
 */
export function openExternalOnClick(event: { preventDefault: () => void; currentTarget: { href: string } }): void {
  const href = event.currentTarget.href;
  if (!isExternalHttpUrl(href)) return;
  event.preventDefault();
  void openExternal(href);
}

/** Copia `text` al portapapeles; devuelve si lo consiguió. */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // WebView2 puede negar el permiso: se intenta el método clásico.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
