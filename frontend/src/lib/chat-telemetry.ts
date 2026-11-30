import type { ChatRouting } from '../types';

const CLOUD_PREFIXES = [
  'gpt-',
  'o1-',
  'o3-',
  'o4-',
  'claude-',
  'gemini-',
  'openrouter/',
  'MiniMax-',
  'chatgpt-',
];

export function engineFromCompletionChunk(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const telemetry = (data as { telemetry?: unknown }).telemetry;
  if (!telemetry || typeof telemetry !== 'object') return undefined;
  const engine = (telemetry as { engine?: unknown }).engine;
  if (typeof engine !== 'string' || !engine.trim()) return undefined;
  return engine.trim();
}

/**
 * Audio this completion produced, if any.
 *
 * Read it from the completion itself. Asking /api/digest instead answers a
 * different question -- whether a digest exists at all -- so once the morning
 * digest had ever written a .wav, every ordinary reply rendered a player for
 * that recording.
 */
export function audioFromCompletionChunk(
  data: unknown,
): { url: string } | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const audio = (data as { audio?: unknown }).audio;
  if (!audio || typeof audio !== 'object') return undefined;
  const url = (audio as { url?: unknown }).url;
  if (typeof url !== 'string' || !url.trim()) return undefined;
  return { url: url.trim() };
}

/**
 * Fork de Javi: qué modelo respondió y por qué (campo ``routing`` del chunk).
 *
 * Va en el primer chunk y se repite en el último; el último manda (si la nube
 * falla, el servidor vuelve al modelo local y lo dice ahí).
 */
export function routingFromCompletionChunk(data: unknown): ChatRouting | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const routing = (data as { routing?: unknown }).routing;
  if (!routing || typeof routing !== 'object') return undefined;
  const { model, where, reason, role } = routing as Record<string, unknown>;
  if (typeof model !== 'string' || !model.trim()) return undefined;
  const out: ChatRouting = {
    model: model.trim(),
    where: where === 'nube' ? 'nube' : 'local',
    reason: typeof reason === 'string' ? reason.trim() : '',
  };
  if (typeof role === 'string' && role) out.role = role;
  return out;
}

/** Fork de Javi: etiqueta corta («☁ modelo · motivo») y texto del ``title``. */
export function routingLabel(routing: ChatRouting): { text: string; title: string } {
  const icon = routing.where === 'nube' ? '☁' : '⌂';
  // «código complejo → nube» queda en «código complejo». En local solo se
  // detalla lo que explica por qué NO se usó la nube; lo demás es «local».
  const head = routing.reason.split('→')[0].trim();
  const explainsLocal = /^(privado|nube no disponible|la nube fall)/.test(head);
  const short = routing.where === 'nube' ? head || 'nube' : explainsLocal ? head : 'local';
  const where = routing.where === 'nube' ? 'en la nube' : 'en local';
  return {
    text: `${icon} ${routing.model} · ${short}`,
    title: `Respondió ${routing.model} (${where})${routing.reason ? `: ${routing.reason}` : ''}`,
  };
}

export function resolveChatEngine({
  routedEngine,
  serverEngine,
  selectedModel,
  selectedOwner,
}: {
  routedEngine?: string;
  serverEngine?: string;
  selectedModel: string;
  selectedOwner?: string;
}): string {
  // The finish chunk describes the backend that handled this exact request.
  // /v1/info describes only the server's configured wrapper (often "multi").
  if (routedEngine?.trim()) return routedEngine.trim();
  if (serverEngine?.trim()) return serverEngine.trim();
  if (selectedOwner === 'litellm') return 'litellm';
  return CLOUD_PREFIXES.some((prefix) => selectedModel.startsWith(prefix))
    ? 'cloud'
    : 'ollama';
}
