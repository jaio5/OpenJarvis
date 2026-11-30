// Fork de Javi: la UI de OAuth siempre deja el enlace a mano y una salida.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OAuthPendingPanel, OAuthSetupGuide } from './OAuthPanels';

describe('OAuthPendingPanel', () => {
  const info = {
    connectorId: 'spotify',
    providerName: 'Spotify',
    authUrl: 'https://accounts.spotify.com/authorize?client_id=cid&state=abc',
    browserOpened: false,
    expiresAt: Date.now() / 1000 + 300,
  };

  it('muestra el enlace de autorización con Copiar, Abrir de nuevo y Cancelar', () => {
    const html = renderToStaticMarkup(<OAuthPendingPanel info={info} onCancel={() => {}} />);
    expect(html).toContain('value="https://accounts.spotify.com/authorize?client_id=cid&amp;state=abc"');
    expect(html).toContain('Copiar enlace');
    expect(html).toContain('Abrir de nuevo');
    expect(html).toContain('Cancelar');
    expect(html).toContain('No se pudo abrir el navegador');
  });
});

describe('OAuthSetupGuide', () => {
  it('guía la creación de la app de Spotify con la redirect URI exacta para copiar', () => {
    const html = renderToStaticMarkup(
      <OAuthSetupGuide
        displayName="Spotify"
        setup={{
          provider: 'spotify',
          display_name: 'Spotify',
          setup_url: 'https://developer.spotify.com/dashboard',
          setup_hint: 'Crea una app…',
          redirect_uri: 'http://127.0.0.1:8888/callback',
          has_credentials: false,
        }}
      />,
    );
    expect(html).toContain('value="http://127.0.0.1:8888/callback"');
    expect(html).toContain('Create app');
    expect(html).toContain('Web API');
    expect(html).toContain('href="https://developer.spotify.com/dashboard"');
  });
});
