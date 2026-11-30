// Fork de Javi: en Tauri los enlaces externos deben ir al plugin shell, no a
// window.open (WebView2 descarta la ventana nueva sin abrir nada).
import { afterEach, describe, expect, it, vi } from 'vitest';

const shellOpen = vi.hoisted(() => vi.fn<(url: string) => Promise<void>>());
vi.mock('@tauri-apps/plugin-shell', () => ({ open: shellOpen }));

afterEach(() => {
  shellOpen.mockReset();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('openExternal', () => {
  it('usa el plugin shell dentro de Tauri y no window.open', async () => {
    const open = vi.fn();
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, open });
    shellOpen.mockResolvedValue(undefined);
    const { openExternal } = await import('./openExternal');

    await expect(openExternal('https://accounts.spotify.com/authorize?a=1&b=2')).resolves.toBe(true);
    expect(shellOpen).toHaveBeenCalledWith('https://accounts.spotify.com/authorize?a=1&b=2');
    expect(open).not.toHaveBeenCalled();
  });

  it('devuelve false si el plugin falla, para ofrecer copiar el enlace', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, open: vi.fn() });
    shellOpen.mockRejectedValue(new Error('scope'));
    const { openExternal } = await import('./openExternal');
    await expect(openExternal('https://developer.spotify.com/dashboard')).resolves.toBe(false);
  });

  it('fuera de Tauri usa window.open con noopener', async () => {
    const open = vi.fn();
    vi.stubGlobal('window', { open });
    const { openExternal } = await import('./openExternal');
    await expect(openExternal('https://example.com/')).resolves.toBe(true);
    expect(open).toHaveBeenCalledWith('https://example.com/', '_blank', 'noopener,noreferrer');
    expect(shellOpen).not.toHaveBeenCalled();
  });

  it.each(['javascript:alert(1)', 'file:///C:/Windows/System32/calc.exe', 'no es una url'])(
    'rechaza %s',
    async (url) => {
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, open: vi.fn() });
      const { openExternal } = await import('./openExternal');
      await expect(openExternal(url)).resolves.toBe(false);
      expect(shellOpen).not.toHaveBeenCalled();
    },
  );
});
