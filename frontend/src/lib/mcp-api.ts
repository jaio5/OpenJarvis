import { apiFetch } from './api';

/**
 * Fork de Javi: cliente de los conectores MCP (`/v1/mcp/*`).
 * Las variables `env` y el `token` llegan enmascarados (`MCP_MASK`); si se
 * devuelven tal cual en un PUT, el servidor conserva el valor anterior.
 */
export const MCP_MASK = '••••';

export interface McpServer {
  name: string;
  type: 'stdio' | 'http';
  enabled: boolean;
  auto_approve: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  token?: string | null;
  include_tools?: string[];
  exclude_tools?: string[];
}

export interface McpServerInput {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  token?: string;
  enabled?: boolean;
  auto_approve?: boolean;
}

export type McpServerPatch = Partial<Omit<McpServerInput, 'name'>>;

export interface McpReload {
  reloaded: boolean;
  restart_required: boolean;
  tools?: number;
  detail?: string;
}

export interface McpServerList {
  servers: McpServer[];
  path: string;
  config_override: boolean;
  mcp_enabled: boolean;
}

export interface McpTestResult {
  ok: boolean;
  tools: { name: string; description: string }[];
  error?: string;
}

export interface McpImportCandidate extends McpServer {
  already_added: boolean;
}

export interface McpImportResult {
  path: string;
  found: boolean;
  servers: McpImportCandidate[];
  error?: string;
}

async function parse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (typeof body?.detail === 'string') detail = body.detail;
    } catch {
      /* sin cuerpo JSON */
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const serverPath = (name: string) => `/v1/mcp/servers/${encodeURIComponent(name)}`;

export async function listMcpServers(): Promise<McpServerList> {
  return parse(await apiFetch('/v1/mcp/servers'));
}

export async function addMcpServer(
  server: McpServerInput,
): Promise<{ server: McpServer; reload: McpReload }> {
  return parse(await apiFetch('/v1/mcp/servers', json('POST', server)));
}

export async function updateMcpServer(
  name: string,
  patch: McpServerPatch,
): Promise<{ server: McpServer; reload: McpReload }> {
  return parse(await apiFetch(serverPath(name), json('PUT', patch)));
}

export async function deleteMcpServer(name: string): Promise<{ deleted: string; reload: McpReload }> {
  return parse(await apiFetch(serverPath(name), { method: 'DELETE' }));
}

export async function testMcpServer(name: string): Promise<McpTestResult> {
  return parse(await apiFetch(`${serverPath(name)}/test`, { method: 'POST' }));
}

export async function previewOpenCodeImport(): Promise<McpImportResult> {
  return parse(await apiFetch('/v1/mcp/import/opencode'));
}

export async function importFromOpenCode(
  names: string[],
): Promise<{ added: string[]; reload: McpReload | null }> {
  return parse(await apiFetch('/v1/mcp/import/opencode', json('POST', { names })));
}

/** Convierte líneas `CLAVE=valor` en un objeto (ignora líneas vacías y `#`). */
export function parseEnvLines(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    env[line.slice(0, eq).trim()] = line.slice(eq + 1);
  }
  return env;
}

/** Divide los argumentos respetando comillas dobles o simples. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** Mensaje corto sobre la recarga tras guardar. */
export function describeReload(reload: McpReload | null | undefined): string | null {
  if (!reload) return null;
  if (reload.restart_required) return reload.detail || 'Reinicia Artemisa para aplicar los cambios.';
  if (!reload.reloaded) return reload.detail ?? null;
  return `Conectores recargados: ${reload.tools ?? 0} herramientas disponibles.`;
}
