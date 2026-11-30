// Fork de Javi: piezas de UI compartidas por los flujos OAuth (Fuentes de
// datos y asistente inicial).
//
// - `CopyField`: valor de solo lectura con botón «Copiar».
// - `OAuthPendingPanel`: mientras se espera la autorización, muestra siempre
//   el enlace con «Copiar enlace» y «Abrir de nuevo» (por si el navegador no
//   se abrió), la cuenta atrás y «Cancelar».
// - `OAuthSetupGuide`: guía paso a paso en español para crear la app OAuth
//   cuando aún no hay Client ID / Client Secret.

import { useEffect, useState } from 'react';
import { copyToClipboard, openExternal, openExternalOnClick } from '../../lib/openExternal';
import type { OAuthSetupInfo } from '../../types/connectors';

const boxStyle = {
  background: 'var(--color-bg)',
  border: '1px solid var(--color-border)',
  borderRadius: 6,
  padding: 10,
} as const;

const smallButton = {
  padding: '5px 10px',
  background: 'var(--color-bg-tertiary)',
  border: '1px solid var(--color-border)',
  borderRadius: 4,
  color: 'var(--color-text)',
  fontSize: 11,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
} as const;

const linkStyle = { color: 'var(--color-accent)', fontSize: 11, textDecoration: 'underline' } as const;

export function CopyField({ value, label = 'Copiar', ariaLabel }: { value: string; label?: string; ariaLabel?: string }) {
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      <input
        readOnly
        value={value}
        aria-label={ariaLabel ?? value}
        onFocus={(e) => e.currentTarget.select()}
        style={{
          flex: 1, minWidth: 0, padding: '5px 8px',
          background: 'var(--color-bg-secondary, var(--color-bg))',
          border: '1px solid var(--color-border)', borderRadius: 4,
          color: 'var(--color-text)', fontSize: 11, fontFamily: 'var(--font-mono, monospace)',
        }}
      />
      <button
        type="button"
        style={smallButton}
        onClick={async () => setCopied((await copyToClipboard(value)) ? 'ok' : 'fail')}
      >
        {copied === 'ok' ? 'Copiado' : copied === 'fail' ? 'Selecciónalo y copia' : label}
      </button>
    </div>
  );
}

function useCountdown(expiresAt: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [expiresAt]);
  if (!expiresAt) return null;
  return Math.max(0, Math.round((expiresAt * 1000 - now) / 1000));
}

export interface OAuthPendingInfo {
  connectorId: string;
  providerName: string;
  authUrl: string;
  browserOpened: boolean;
  /** Segundos epoch en los que el backend cierra la espera. */
  expiresAt: number;
}

export function OAuthPendingPanel({ info, onCancel }: { info: OAuthPendingInfo; onCancel: () => void }) {
  const remaining = useCountdown(info.expiresAt);
  const [reopenFailed, setReopenFailed] = useState(false);
  const mins = remaining === null ? null : Math.floor(remaining / 60);
  const secs = remaining === null ? null : String(remaining % 60).padStart(2, '0');

  return (
    <div style={{ ...boxStyle, marginTop: 8 }} role="status" aria-live="polite">
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--color-warning)', marginBottom: 6 }}>
        <div className="animate-spin" style={{ width: 12, height: 12, borderRadius: '50%', border: '2px solid var(--color-warning)', borderTopColor: 'transparent' }} />
        Esperando a que autorices en {info.providerName}…
        {mins !== null && <span style={{ marginLeft: 'auto', color: 'var(--color-text-tertiary)' }}>{mins}:{secs}</span>}
      </div>
      <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 6 }}>
        {info.browserOpened && !reopenFailed
          ? 'Se ha abierto el navegador. Si no ves la página, copia este enlace y pégalo en tu navegador:'
          : 'No se pudo abrir el navegador automáticamente. Copia este enlace y pégalo en tu navegador:'}
      </div>
      <CopyField value={info.authUrl} label="Copiar enlace" ariaLabel="Enlace de autorización" />
      <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
        <button
          type="button"
          style={smallButton}
          onClick={async () => setReopenFailed(!(await openExternal(info.authUrl)))}
        >
          Abrir de nuevo
        </button>
        <button
          type="button"
          style={{ ...smallButton, marginLeft: 'auto', color: 'var(--color-error)' }}
          onClick={onCancel}
        >
          Cancelar
        </button>
      </div>
    </div>
  );
}

interface GuideStep {
  text: string;
  url?: string;
  urlLabel?: string;
  copy?: string;
}

function guideSteps(setup: OAuthSetupInfo, displayName: string): GuideStep[] {
  const redirect = setup.redirect_uri;
  if (setup.provider === 'spotify') {
    return [
      {
        text: 'Abre el panel de desarrolladores de Spotify e inicia sesión con tu cuenta de Spotify (acepta los términos si es la primera vez).',
        url: setup.setup_url,
        urlLabel: 'Abrir developer.spotify.com',
      },
      { text: 'Pulsa «Create app». Pon el nombre y la descripción que quieras (por ejemplo, «Artemisa»). La «Website» puedes dejarla vacía.' },
      {
        text: 'En «Redirect URIs» pega exactamente esta dirección y pulsa «Add». Tiene que ser 127.0.0.1, no «localhost» (Spotify ya no admite localhost):',
        copy: redirect,
      },
      { text: 'En «Which API/SDKs are you planning to use?» marca «Web API», acepta las condiciones y pulsa «Save».' },
      { text: 'Entra en «Settings» de la app: copia el «Client ID» y, con «View client secret», el «Client Secret».' },
      { text: 'Pégalos aquí abajo y pulsa «Connect». Se abrirá el navegador para que autorices el acceso; al terminar vuelve a Artemisa.' },
      { text: 'Nota: mientras la app esté en «Development mode» solo funciona con tu propia cuenta (o las que añadas en «User Management»).' },
    ];
  }
  if (setup.provider === 'google') {
    return [
      {
        text: 'Abre Google Cloud Console, crea un proyecto (o usa uno existente) y activa las APIs que vayas a usar (Drive, Calendar, Gmail, Contacts/People, Tasks).',
        url: 'https://console.cloud.google.com/apis/library',
        urlLabel: 'Abrir la biblioteca de APIs',
      },
      { text: 'Configura la «Pantalla de consentimiento OAuth» (tipo externo) y añade tu cuenta de Google como usuario de prueba.' },
      {
        text: 'En «Credenciales» pulsa «+ Crear credenciales» → «ID de cliente de OAuth» → tipo «Aplicación de escritorio» → «Crear». No hace falta registrar ninguna redirect URI.',
        url: setup.setup_url,
        urlLabel: 'Abrir Credenciales',
      },
      { text: 'Copia el ID de cliente y el secreto, pégalos aquí abajo y pulsa «Connect». Se abrirá el navegador para autorizar.' },
    ];
  }
  if (setup.provider === 'strava') {
    return [
      { text: 'Abre los ajustes de API de Strava y crea una aplicación.', url: setup.setup_url, urlLabel: 'Abrir strava.com/settings/api' },
      { text: 'En «Authorization Callback Domain» escribe:', copy: '127.0.0.1' },
      { text: 'Copia el «Client ID» y el «Client Secret», pégalos aquí abajo y pulsa «Connect». Se abrirá el navegador para autorizar.' },
    ];
  }
  return [
    { text: `${setup.setup_hint}.`, url: setup.setup_url, urlLabel: `Abrir el panel de ${displayName}` },
    ...(redirect ? [{ text: 'Si te pide una Redirect URI, usa exactamente:', copy: redirect }] : []),
    { text: 'Pega el Client ID y el Client Secret aquí abajo y pulsa «Connect». Se abrirá el navegador para autorizar.' },
  ];
}

export function OAuthSetupGuide({ setup, displayName }: { setup: OAuthSetupInfo; displayName: string }) {
  const steps = guideSteps(setup, displayName);
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ color: 'var(--color-accent-purple)', fontSize: 10, fontWeight: 600, marginBottom: 6 }}>
        CONFIGURACIÓN NECESARIA · CREA TU APP DE {displayName.toUpperCase()}
      </div>
      {steps.map((step, i) => (
        <div key={i} style={{ ...boxStyle, marginBottom: 6 }}>
          <div style={{ color: 'var(--color-accent-purple)', fontSize: 10, fontWeight: 600, marginBottom: 3 }}>
            PASO {i + 1}
          </div>
          <div style={{ fontSize: 12, marginBottom: step.url || step.copy ? 6 : 0 }}>{step.text}</div>
          {step.copy && <CopyField value={step.copy} ariaLabel={step.copy} />}
          {step.url && (
            <a href={step.url} target="_blank" rel="noopener noreferrer" onClick={openExternalOnClick} style={linkStyle}>
              {step.urlLabel || 'Abrir'} &rarr;
            </a>
          )}
        </div>
      ))}
    </div>
  );
}
