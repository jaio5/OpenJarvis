import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Download, Plug, Plus, Play, RefreshCw, Trash2, X } from 'lucide-react';
import {
  addMcpServer,
  deleteMcpServer,
  describeReload,
  importFromOpenCode,
  listMcpServers,
  parseEnvLines,
  previewOpenCodeImport,
  splitArgs,
  testMcpServer,
  updateMcpServer,
  type McpImportResult,
  type McpServer,
  type McpServerList,
  type McpTestResult,
} from '../lib/mcp-api';

/**
 * Fork de Javi: conectores MCP configurables desde Ajustes, como los de
 * Claude Desktop. Se guardan en `mcp.json` y el servidor los recarga en
 * caliente; sus herramientas piden aprobación en la campana salvo que se
 * marque «Aprobar automáticamente».
 */

const btn = {
  border: '1px solid var(--color-border)',
  color: 'var(--color-text)',
  background: 'transparent',
} as const;

const input = {
  background: 'var(--color-bg-secondary)',
  border: '1px solid var(--color-border)',
  color: 'var(--color-text)',
} as const;

function Switch({ checked, onChange, label, disabled }: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="relative w-9 h-5 rounded-full shrink-0 cursor-pointer transition-colors"
      style={{
        background: checked ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
        opacity: disabled ? 0.6 : 1,
      }}
    >
      <span
        className="absolute top-0.5 w-4 h-4 rounded-full transition-all"
        style={{ left: checked ? '18px' : '2px', background: 'var(--color-on-accent, #fff)' }}
      />
    </button>
  );
}

function summary(s: McpServer): string {
  if (s.type === 'http') return s.url ?? '';
  return [s.command, ...(s.args ?? [])].join(' ');
}

function ToolsResult({ result, onClose }: { result: McpTestResult; onClose: () => void }) {
  return (
    <div
      className="mt-2 rounded-md p-2 text-xs"
      style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
    >
      <div className="flex items-center justify-between mb-1">
        <span style={{ color: result.ok ? 'var(--color-success)' : 'var(--color-error)' }}>
          {result.ok
            ? `Conectado: ${result.tools.length} herramienta${result.tools.length === 1 ? '' : 's'}`
            : `Error: ${result.error ?? 'desconocido'}`}
        </span>
        <button onClick={onClose} aria-label="Cerrar" className="cursor-pointer" style={{ color: 'var(--color-text-tertiary)' }}>
          <X size={12} />
        </button>
      </div>
      {result.ok && result.tools.length > 0 && (
        <ul className="flex flex-col gap-1 max-h-48 overflow-y-auto">
          {result.tools.map((t) => (
            <li key={t.name}>
              <code style={{ color: 'var(--color-text)' }}>{t.name}</code>
              {t.description && (
                <span style={{ color: 'var(--color-text-tertiary)' }}> — {t.description}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AddForm({ onAdded, onCancel }: { onAdded: (msg: string | null) => void; onCancel: () => void }) {
  const [kind, setKind] = useState<'stdio' | 'http'>('stdio');
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [env, setEnv] = useState('');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [autoApprove, setAutoApprove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await addMcpServer(
        kind === 'stdio'
          ? { name: name.trim(), command: command.trim(), args: splitArgs(args), env: parseEnvLines(env), auto_approve: autoApprove }
          : { name: name.trim(), url: url.trim(), token: token.trim() || undefined, auto_approve: autoApprove },
      );
      onAdded(describeReload(res.reload));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const field = 'w-full px-2.5 py-1.5 rounded-md text-xs outline-none';
  const labelCls = 'flex flex-col gap-1 text-xs';
  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-2.5 rounded-lg p-3"
      style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}
    >
      <div className="flex gap-2" role="radiogroup" aria-label="Tipo de conector">
        {(['stdio', 'http'] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={kind === k}
            onClick={() => setKind(k)}
            className="px-2.5 py-1 rounded-md text-xs cursor-pointer"
            style={{
              ...btn,
              background: kind === k ? 'var(--color-accent-subtle)' : 'transparent',
              borderColor: kind === k ? 'var(--color-accent)' : 'var(--color-border)',
            }}
          >
            {k === 'stdio' ? 'Local (comando)' : 'Remoto (HTTP)'}
          </button>
        ))}
      </div>
      <label className={labelCls}>
        Nombre
        <input className={field} style={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="github" required />
      </label>
      {kind === 'stdio' ? (
        <>
          <label className={labelCls}>
            Comando
            <input className={field} style={input} value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" required />
          </label>
          <label className={labelCls}>
            Argumentos
            <input className={field} style={input} value={args} onChange={(e) => setArgs(e.target.value)} placeholder="-y @modelcontextprotocol/server-github" />
          </label>
          <label className={labelCls}>
            Variables de entorno (una por línea, CLAVE=valor)
            <textarea
              className={`${field} font-mono`}
              style={input}
              rows={3}
              value={env}
              onChange={(e) => setEnv(e.target.value)}
              placeholder="GITHUB_TOKEN=ghp_..."
              spellCheck={false}
              autoComplete="off"
            />
          </label>
        </>
      ) : (
        <>
          <label className={labelCls}>
            URL
            <input className={field} style={input} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://127.0.0.1:8080/mcp" required />
          </label>
          <label className={labelCls}>
            Token (opcional, se envía como Bearer)
            <input className={field} style={input} type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
          </label>
        </>
      )}
      <label className="flex items-center gap-2 text-xs cursor-pointer">
        <input type="checkbox" checked={autoApprove} onChange={(e) => setAutoApprove(e.target.checked)} />
        Aprobar automáticamente (sus herramientas no pasarán por la campana)
      </label>
      {error && <div className="text-xs" style={{ color: 'var(--color-error)' }}>{error}</div>}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy}
          className="px-3 py-1.5 rounded-md text-xs cursor-pointer"
          style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent, #fff)', opacity: busy ? 0.6 : 1 }}
        >
          {busy ? 'Conectando…' : 'Añadir'}
        </button>
        <button type="button" onClick={onCancel} className="px-3 py-1.5 rounded-md text-xs cursor-pointer" style={btn}>
          Cancelar
        </button>
      </div>
    </form>
  );
}

export function McpConnectors() {
  const [data, setData] = useState<McpServerList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, McpTestResult>>({});
  const [adding, setAdding] = useState(false);
  const [imported, setImported] = useState<McpImportResult | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await listMcpServers());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (key: string, fn: () => Promise<string | null | void>) => {
    setBusy(key);
    setError(null);
    try {
      const msg = await fn();
      if (typeof msg === 'string') setNotice(msg);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const toggle = (s: McpServer, enabled: boolean) =>
    run(`toggle:${s.name}`, async () => describeReload((await updateMcpServer(s.name, { enabled })).reload));

  const remove = (s: McpServer) => {
    if (!window.confirm(`¿Borrar el conector «${s.name}»?`)) return;
    void run(`delete:${s.name}`, async () => {
      setTests(({ [s.name]: _omit, ...rest }) => rest);
      return describeReload((await deleteMcpServer(s.name)).reload);
    });
  };

  const probe = async (s: McpServer) => {
    setBusy(`test:${s.name}`);
    try {
      const result = await testMcpServer(s.name);
      setTests((t) => ({ ...t, [s.name]: result }));
    } catch (e) {
      setTests((t) => ({ ...t, [s.name]: { ok: false, tools: [], error: e instanceof Error ? e.message : String(e) } }));
    } finally {
      setBusy(null);
    }
  };

  const lookOpenCode = () =>
    run('import', async () => {
      setImported(await previewOpenCodeImport());
    });

  const addImported = (name: string) =>
    run(`import:${name}`, async () => {
      const res = await importFromOpenCode([name]);
      setImported(await previewOpenCodeImport());
      return describeReload(res.reload);
    });

  const servers = data?.servers ?? [];
  return (
    <div className="flex flex-col gap-3 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
      <div
        className="flex items-start gap-2 rounded-md p-2.5"
        style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
      >
        <AlertTriangle size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--color-warning)' }} />
        <span>
          Conectar un servidor MCP le da a Artemisa acceso a todo lo que ese servidor exponga
          (archivos, cuentas, programas…). Añade solo servidores en los que confíes. Sus herramientas
          piden tu aprobación en la campana salvo que marques «Aprobar automáticamente».
        </span>
      </div>

      {data?.config_override && (
        <div style={{ color: 'var(--color-warning)' }}>
          config.toml define <code>[tools.mcp] servers</code> y tiene prioridad: estos conectores no se usarán
          mientras esté ahí.
        </div>
      )}
      {data && !data.mcp_enabled && (
        <div style={{ color: 'var(--color-warning)' }}>MCP está desactivado en config.toml.</div>
      )}

      {servers.length === 0 && data && <div style={{ color: 'var(--color-text-tertiary)' }}>No hay conectores todavía.</div>}

      <ul className="flex flex-col gap-2">
        {servers.map((s) => (
          <li
            key={s.name}
            className="rounded-lg p-2.5"
            style={{ border: '1px solid var(--color-border)', opacity: s.enabled ? 1 : 0.75 }}
          >
            <div className="flex items-center gap-2">
              <Plug size={14} className="shrink-0" style={{ color: s.enabled ? 'var(--color-success)' : 'var(--color-text-tertiary)' }} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5" style={{ color: 'var(--color-text)' }}>
                  <span className="text-sm truncate">{s.name}</span>
                  <span
                    className="px-1.5 rounded text-[10px] uppercase"
                    style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text-secondary)' }}
                  >
                    {s.type === 'http' ? 'HTTP' : 'local'}
                  </span>
                  {s.auto_approve && (
                    <span className="text-[10px]" style={{ color: 'var(--color-warning)' }}>sin aprobación</span>
                  )}
                </div>
                <div className="truncate font-mono" title={summary(s)} style={{ color: 'var(--color-text-tertiary)' }}>
                  {summary(s)}
                </div>
                {s.env && Object.keys(s.env).length > 0 && (
                  <div style={{ color: 'var(--color-text-tertiary)' }}>Variables: {Object.keys(s.env).join(', ')}</div>
                )}
              </div>
              <button
                onClick={() => void probe(s)}
                disabled={busy !== null}
                className="flex items-center gap-1 px-2 py-1 rounded-md cursor-pointer"
                style={btn}
              >
                {busy === `test:${s.name}` ? <RefreshCw size={12} className="animate-spin" /> : <Play size={12} />} Probar
              </button>
              <button
                onClick={() => remove(s)}
                disabled={busy !== null}
                aria-label={`Borrar ${s.name}`}
                className="flex items-center gap-1 px-2 py-1 rounded-md cursor-pointer"
                style={{ ...btn, color: 'var(--color-error)' }}
              >
                <Trash2 size={12} /> Borrar
              </button>
              <Switch
                checked={s.enabled}
                disabled={busy !== null}
                label={s.enabled ? `Desactivar ${s.name}` : `Activar ${s.name}`}
                onChange={(v) => void toggle(s, v)}
              />
            </div>
            {tests[s.name] && (
              <ToolsResult
                result={tests[s.name]}
                onClose={() => setTests(({ [s.name]: _omit, ...rest }) => rest)}
              />
            )}
          </li>
        ))}
      </ul>

      {adding ? (
        <AddForm
          onAdded={(msg) => {
            setAdding(false);
            setNotice(msg);
            void load();
          }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          <button onClick={() => setAdding(true)} className="flex items-center gap-1.5 px-2.5 py-1 rounded-md cursor-pointer" style={btn}>
            <Plus size={12} /> Añadir conector
          </button>
          <button
            onClick={() => void lookOpenCode()}
            disabled={busy !== null}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-md cursor-pointer"
            style={btn}
          >
            <Download size={12} /> Importar de OpenCode
          </button>
        </div>
      )}

      {imported && (
        <div className="rounded-lg p-2.5" style={{ border: '1px solid var(--color-border)' }}>
          <div className="flex items-center justify-between mb-1.5">
            <span style={{ color: 'var(--color-text)' }}>Servidores en OpenCode</span>
            <button onClick={() => setImported(null)} aria-label="Cerrar" className="cursor-pointer" style={{ color: 'var(--color-text-tertiary)' }}>
              <X size={12} />
            </button>
          </div>
          {imported.error ? (
            <div style={{ color: 'var(--color-error)' }}>{imported.error}</div>
          ) : !imported.found ? (
            <div>No se encontró {imported.path}.</div>
          ) : imported.servers.length === 0 ? (
            <div>OpenCode no tiene servidores MCP configurados.</div>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {imported.servers.map((s) => (
                <li key={s.name} className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <span style={{ color: 'var(--color-text)' }}>{s.name}</span>{' '}
                    <span className="font-mono" style={{ color: 'var(--color-text-tertiary)' }}>{summary(s)}</span>
                    {!s.enabled && <span style={{ color: 'var(--color-text-tertiary)' }}> (desactivado en OpenCode)</span>}
                  </div>
                  <button
                    onClick={() => void addImported(s.name)}
                    disabled={s.already_added || busy !== null}
                    className="px-2 py-0.5 rounded-md cursor-pointer"
                    style={{ ...btn, opacity: s.already_added ? 0.5 : 1 }}
                  >
                    {s.already_added ? 'Añadido' : 'Añadir'}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {notice && <div style={{ color: 'var(--color-text-secondary)' }}>{notice}</div>}
      {error && <div style={{ color: 'var(--color-error)' }}>No se pudo completar: {error}</div>}
    </div>
  );
}
