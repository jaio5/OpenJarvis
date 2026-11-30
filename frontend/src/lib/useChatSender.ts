/**
 * Fork de Javi: camino único para mandar un turno al modelo.
 *
 * Antes vivía dentro de `InputArea.sendMessage`. Se ha sacado aquí para que
 * enviar, editar un mensaje (rama nueva) y regenerar una respuesta usen
 * exactamente lo mismo: adjuntos (`buildApiContent`, las imágenes solo en el
 * mensaje que las trae), «Pensar», `project_id`, Deep Research, eventos SSE,
 * telemetría y, al terminar, la subida al servidor. El autoplay de voz lo
 * dispara `ChatArea` al ver que la última respuesta ha terminado, así que
 * funciona igual para los tres casos.
 *
 * Solo hay una generación a la vez (el `streamState` del store es global),
 * así que el AbortController y el temporizador son del módulo: el botón de
 * parar de la caja de texto corta también una regeneración.
 */
import { toast } from 'sonner';
import { useAppStore, generateId } from './store';
import { streamChat, streamResearch } from './sse';
import { fetchSavings } from './api';
import { serializeToolCallArguments } from './tool-call';
import {
  audioFromCompletionChunk,
  engineFromCompletionChunk,
  routingFromCompletionChunk,
  resolveChatEngine,
} from './chat-telemetry';
import { stripThinkTags } from './message-text';
import { hasAttachments } from './attachment-privacy';
import { buildApiContent } from './attachments';
import { activePath, parentOf } from './branches';
import type {
  AttachmentMeta,
  ChatMessage,
  ChatRouting,
  MessageTelemetry,
  ResearchSearchTrace,
  ResearchSource,
  TokenUsage,
  ToolCallInfo,
} from '../types';

// ── Preferencia «Pensar» ─────────────────────────────────────────────

const THINK_KEY = 'artemisa-think';

export function getThinkPreference(): boolean {
  try {
    return localStorage.getItem(THINK_KEY) === '1';
  } catch {
    return false;
  }
}

export function setThinkPreference(v: boolean): void {
  try {
    localStorage.setItem(THINK_KEY, v ? '1' : '0');
  } catch {
    // sin almacenamiento: solo dura esta sesión
  }
}

// ── Imágenes de cada mensaje ─────────────────────────────────────────
// Las imágenes completas (data URL) no se guardan en el historial, solo su
// miniatura. Se recuerdan en memoria durante la sesión para poder editar o
// regenerar un turno con imágenes sin volver a adjuntarlas.

const imagesByMessage = new Map<string, string[]>();

// ── Generación en curso ──────────────────────────────────────────────

let currentAbort: AbortController | null = null;
let currentTimer: ReturnType<typeof setInterval> | null = null;

function clearTimer() {
  if (currentTimer) {
    clearInterval(currentTimer);
    currentTimer = null;
  }
}

/** Para la generación en curso (si la hay). */
export function stopStreaming(): void {
  currentAbort?.abort();
  clearTimer();
  useAppStore.getState().resetStream();
}

export interface TurnOptions {
  think: boolean;
  deepResearch: boolean;
}

export interface NewUserMessage {
  content: string;
  attachments?: AttachmentMeta[];
  contextText?: string;
  /** Imágenes completas (data URL) que viajan con este mensaje. */
  images?: string[];
}

function canStart(): boolean {
  const st = useAppStore.getState();
  if (st.streamState.isStreaming) return false;
  if (!st.selectedModel) {
    toast.error('Elige un modelo primero (Ctrl+K)');
    return false;
  }
  return true;
}

function conversationOf(convId: string) {
  return useAppStore.getState().conversations.find((c) => c.id === convId);
}

/** Envía un mensaje nuevo al final de la rama activa (o crea el chat). */
export async function sendUserMessage(msg: NewUserMessage, opts: TurnOptions): Promise<void> {
  if (!canStart()) return;
  const app = useAppStore.getState();
  let convId = app.activeId;
  if (!convId) convId = app.createConversation(app.selectedModel);
  const userMsg: ChatMessage = {
    id: generateId(),
    role: 'user',
    content: msg.content,
    timestamp: Date.now(),
    ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
    ...(msg.contextText ? { contextText: msg.contextText } : {}),
  };
  if (msg.images?.length) imagesByMessage.set(userMsg.id, msg.images);
  useAppStore.getState().addMessage(convId, userMsg);
  await streamAssistantTurn(convId, userMsg.id, opts);
}

/**
 * Edita un mensaje del usuario: crea una rama nueva desde ese punto con el
 * texto nuevo (conserva adjuntos y documentos) y genera la respuesta.
 */
export async function editUserMessage(
  convId: string,
  messageId: string,
  newContent: string,
  opts: TurnOptions,
): Promise<void> {
  const content = newContent.trim();
  if (!content || !canStart()) return;
  const conv = conversationOf(convId);
  const original = conv?.messages.find((m) => m.id === messageId);
  if (!conv || !original || original.role !== 'user') return;
  const userMsg: ChatMessage = {
    id: generateId(),
    role: 'user',
    content,
    timestamp: Date.now(),
    parentId: parentOf(conv.messages, messageId),
    ...(original.attachments ? { attachments: original.attachments } : {}),
    ...(original.contextText ? { contextText: original.contextText } : {}),
  };
  const images = imagesByMessage.get(messageId);
  if (images) imagesByMessage.set(userMsg.id, images);
  useAppStore.getState().addMessage(convId, userMsg);
  await streamAssistantTurn(convId, userMsg.id, opts);
}

/** Regenera una respuesta: otra versión hermana colgando del mismo mensaje. */
export async function regenerateReply(
  convId: string,
  assistantId: string,
  opts: TurnOptions,
): Promise<void> {
  if (!canStart()) return;
  const conv = conversationOf(convId);
  if (!conv) return;
  const userId = parentOf(conv.messages, assistantId);
  const userMsg = userId ? conv.messages.find((m) => m.id === userId) : undefined;
  if (!userMsg || userMsg.role !== 'user') return;
  await streamAssistantTurn(convId, userMsg.id, opts);
}

/**
 * Genera la respuesta al mensaje `userMsgId` (que ya está en el chat) y la
 * añade como hija suya. El historial que se manda es el camino hasta él.
 */
async function streamAssistantTurn(
  convId: string,
  userMsgId: string,
  { think, deepResearch }: TurnOptions,
): Promise<void> {
  const app = useAppStore.getState();
  const { addMessage, updateLastAssistant, setStreamState, resetStream } = app;
  const selectedModel = app.selectedModel;
  const { temperature, maxTokens } = app.settings;

  const conv = conversationOf(convId);
  if (!conv) return;
  const history = activePath(conv.messages, userMsgId);
  const userMsg = history[history.length - 1];
  if (!userMsg || userMsg.id !== userMsgId) return;
  const content = userMsg.content;
  const images = imagesByMessage.get(userMsgId) ?? [];
  const projectId = conv.projectId;

  // Build API messages before adding assistant placeholder
  const apiMessages = history.map((m) => ({
    role: m.role,
    content: buildApiContent(
      // El razonamiento de turnos anteriores no se reenvía: gasta tokens
      // y enseña al modelo a escribir <think> en la respuesta.
      m.role === 'assistant' ? stripThinkTags(m.content) : m.content,
      m.contextText,
      m.id === userMsgId ? images : [],
    ),
  }));
  // Fork de Javi: las imágenes solo viajan con su mensaje y `contextText`
  // puede haberse recortado de la caché; los metadatos de adjuntos de todo el
  // historial dicen al servidor que la conversación es privada.
  const historyHasAttachments = hasAttachments(history);

  const assistantMsg: ChatMessage = {
    id: generateId(),
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    isResearch: deepResearch || undefined,
    parentId: userMsgId,
  };
  addMessage(convId, assistantMsg);

  // Start streaming
  const startTime = Date.now();
  clearTimer();
  currentTimer = setInterval(() => {
    setStreamState({ elapsedMs: Date.now() - startTime });
  }, 100);

  const controller = new AbortController();
  currentAbort = controller;

  let accumulatedContent = '';
  let usage: TokenUsage | undefined;
  let complexity: { score: number; tier: string; suggested_max_tokens: number } | undefined;
  let audioMeta: { url: string } | undefined;
  let routedEngine: string | undefined;
  let routing: ChatRouting | undefined; // Fork de Javi: modelo que respondió
  const toolCalls: ToolCallInfo[] = [];
  const researchTraces: ResearchSearchTrace[] = [];
  const researchSourcesByRef = new Map<number, ResearchSource>();
  const flushSources = () =>
    Array.from(researchSourcesByRef.values()).sort((a, b) => a.ref - b.ref);
  let lastFlush = 0;
  let ttftMs: number | undefined;

  setStreamState({
    conversationId: convId,
    isStreaming: true,
    phase: deepResearch ? 'Researching...' : 'Generating...',
    elapsedMs: 0,
    activeToolCalls: [],
    content: '',
  });
  useAppStore.getState().addLogEntry({
    timestamp: Date.now(),
    level: 'info',
    category: 'chat',
    message: deepResearch
      ? `Research: "${content.slice(0, 80)}${content.length > 80 ? '...' : ''}"`
      : `Request: "${content.slice(0, 80)}${content.length > 80 ? '...' : ''}" → ${selectedModel}`,
  });

  try {
    if (deepResearch) {
      for await (const ev of streamResearch(
        content,
        selectedModel,
        controller.signal,
        projectId, // Fork de Javi: regla del proyecto privado
      )) {
        if (ev.type === 'search_call') {
          const trace: ResearchSearchTrace = {
            id: generateId(),
            query: ev.arguments?.query ?? '',
            person: ev.arguments?.person,
            timeRange: ev.arguments?.time_range,
            status: 'pending',
          };
          researchTraces.push(trace);
          setStreamState({ phase: `Searching: ${trace.query}` });
          updateLastAssistant(
            convId,
            accumulatedContent,
            undefined,
            undefined,
            undefined,
            undefined,
            [...researchTraces],
            flushSources(),
          );
          useAppStore.getState().addLogEntry({
            timestamp: Date.now(),
            level: 'info',
            category: 'tool',
            message: `Search: "${trace.query}"${trace.person ? ` (person: ${trace.person})` : ''}`,
          });
        } else if (ev.type === 'search_result') {
          const pending = [...researchTraces].reverse().find((t) => t.status === 'pending');
          if (pending) {
            pending.status = 'complete';
            pending.numHits = ev.num_hits;
            pending.topTitles = ev.top_titles;
          }
          if (ev.sources) {
            for (const src of ev.sources) {
              if (src && typeof src.ref === 'number' && !researchSourcesByRef.has(src.ref)) {
                researchSourcesByRef.set(src.ref, src);
              }
            }
          }
          updateLastAssistant(
            convId,
            accumulatedContent,
            undefined,
            undefined,
            undefined,
            undefined,
            [...researchTraces],
            flushSources(),
          );
        } else if (ev.type === 'synthesis') {
          if (!ttftMs) ttftMs = Date.now() - startTime;
          accumulatedContent += ev.text;
          setStreamState({ content: accumulatedContent, phase: '' });
          const now = Date.now();
          if (now - lastFlush >= 80) {
            updateLastAssistant(
              convId,
              accumulatedContent,
              undefined,
              undefined,
              undefined,
              undefined,
              [...researchTraces],
              flushSources(),
            );
            lastFlush = now;
          }
        } else if (ev.type === 'system_metrics') {
          // Live GPU sample — feed straight to the System panel so Power
          // (W) and Energy (kJ) tick up in real time as the agent runs.
          useAppStore.getState().setLiveEnergy({
            power_w: ev.power_w,
            energy_j: ev.energy_j,
            duration_s: ev.duration_s,
          });
        } else if (ev.type === 'error') {
          // Backend setup/worker failure (Ollama down, planner model
          // missing, KnowledgeStore locked, etc.). Without surfacing the
          // message, the user sees only the generic "No response was
          // generated" fallback and has no way to self-diagnose.
          const msg = ev.message || 'Research failed (no detail provided)';
          accumulatedContent = accumulatedContent
            ? `${accumulatedContent}\n\n**Research stopped:** ${msg}`
            : `**Research failed:** ${msg}`;
          setStreamState({ content: accumulatedContent, phase: '' });
          useAppStore.getState().addLogEntry({
            timestamp: Date.now(),
            level: 'error',
            category: 'chat',
            message: `Deep Research error: ${msg}`,
          });
          toast.error(msg, { duration: 8000 });
        } else if (ev.type === 'done') {
          if (ev.usage) {
            usage = {
              prompt_tokens: ev.usage.prompt_tokens ?? 0,
              completion_tokens: ev.usage.completion_tokens ?? 0,
              total_tokens:
                ev.usage.total_tokens ??
                (ev.usage.prompt_tokens ?? 0) + (ev.usage.completion_tokens ?? 0),
            };
            // Optimistically roll this research turn into the session
            // counters so the Session panel updates the moment the
            // stream finishes, regardless of how /v1/savings aggregates
            // research telemetry server-side.
            useAppStore.getState().incrementSavings(usage);
          }
          // Hold the final live numbers visible for a beat so the panel
          // doesn't flash to 0 between the SSE close and the next
          // /v1/telemetry/energy poll picking up the persisted record.
          window.setTimeout(() => {
            useAppStore.getState().setLiveEnergy(null);
          }, 1500);
          break;
        }
      }
    } else {
      for await (const sseEvent of streamChat(
        {
          model: selectedModel,
          messages: apiMessages,
          stream: true,
          temperature,
          max_tokens: maxTokens,
          ...(think ? { think: true } : {}),
          ...(projectId ? { project_id: projectId } : {}),
          ...(historyHasAttachments ? { has_attachments: true } : {}),
        },
        controller.signal,
      )) {
        // ── Procesado de cada evento SSE del chat ──────────────────────
        const eventName = sseEvent.event;

        if (eventName === 'agent_turn_start') {
          setStreamState({ phase: 'Agent thinking...' });
        } else if (eventName === 'inference_start') {
          setStreamState({ phase: 'Generating...' });
          useAppStore.getState().addLogEntry({
            timestamp: Date.now(), level: 'info', category: 'chat',
            message: `Generating with ${selectedModel}...`,
          });
        } else if (eventName === 'tool_call_start') {
          try {
            const data = JSON.parse(sseEvent.data);
            const tc: ToolCallInfo = {
              id: generateId(),
              tool: data.tool,
              arguments: serializeToolCallArguments(data.arguments),
              status: 'running',
            };
            toolCalls.push(tc);
            setStreamState({
              phase: `Calling ${data.tool}...`,
              activeToolCalls: [...toolCalls],
            });
            updateLastAssistant(convId, accumulatedContent, [...toolCalls]);
            useAppStore.getState().addLogEntry({
              timestamp: Date.now(), level: 'info', category: 'tool',
              message: `Calling ${data.tool}(${serializeToolCallArguments(data.arguments)})`,
            });
          } catch {}
        } else if (eventName === 'tool_call_end') {
          try {
            const data = JSON.parse(sseEvent.data);
            const tc = toolCalls.find(
              (t) => t.tool === data.tool && t.status === 'running',
            );
            if (tc) {
              tc.status = data.success ? 'success' : 'error';
              tc.latency = data.latency;
              tc.result = data.result;
            }
            setStreamState({
              phase: 'Generating...',
              activeToolCalls: [...toolCalls],
            });
            updateLastAssistant(convId, accumulatedContent, [...toolCalls]);
          } catch {}
        } else {
          // Trozo de la respuesta (formato OpenAI): texto, uso, audio, motor…
          try {
            const data = JSON.parse(sseEvent.data);
            const delta = data.choices?.[0]?.delta;
            if (data.usage) usage = data.usage;
            if (data.complexity) complexity = data.complexity;
            audioMeta = audioFromCompletionChunk(data) ?? audioMeta;
            routedEngine = engineFromCompletionChunk(data) ?? routedEngine;
            routing = routingFromCompletionChunk(data) ?? routing; // Fork de Javi
            if (delta?.content) {
              if (!ttftMs) ttftMs = Date.now() - startTime;
              accumulatedContent += delta.content;
              setStreamState({ content: accumulatedContent, phase: '' });

              const now = Date.now();
              if (now - lastFlush >= 80) {
                updateLastAssistant(
                  convId,
                  accumulatedContent,
                  toolCalls.length > 0 ? [...toolCalls] : undefined,
                );
                lastFlush = now;
              }
            }
            if (data.choices?.[0]?.finish_reason === 'stop') break;
          } catch {}
        }
      }
    }
  } catch (err: any) {
    if (err.name === 'AbortError') {
      // User cancelled or model switch — keep whatever was accumulated
      if (!accumulatedContent) accumulatedContent = '(Generation stopped)';
    } else {
      const errMsg = err?.message || String(err);
      accumulatedContent = accumulatedContent || `Error: ${errMsg}`;
      useAppStore.getState().addLogEntry({
        timestamp: Date.now(), level: 'error', category: 'chat',
        message: `Stream error: ${errMsg}`,
      });
    }
    // If we tore out mid-research, make sure the live System panel
    // numbers don't get stuck on the last sample.
    useAppStore.getState().setLiveEnergy(null);
  } finally {
    if (!accumulatedContent) {
      accumulatedContent = 'No response was generated. Please try again.';
    }
    const totalMs = Date.now() - startTime;
    const appState = useAppStore.getState();
    const selectedOwner = appState.models.find((m) => m.id === selectedModel)?.owned_by;
    const engineLabel = resolveChatEngine({
      routedEngine,
      serverEngine: appState.serverInfo?.engine,
      selectedModel,
      selectedOwner,
    });
    const telemetry: MessageTelemetry = {
      engine: engineLabel,
      model_id: selectedModel,
      total_ms: totalMs,
      ttft_ms: ttftMs,
      tokens_per_sec: usage?.completion_tokens
        ? usage.completion_tokens / (totalMs / 1000)
        : undefined,
      complexity_score: complexity?.score,
      complexity_tier: complexity?.tier,
      suggested_max_tokens: complexity?.suggested_max_tokens,
      routing,
    };
    // audioMeta comes from the completion itself, above: the server sets it
    // only when this run produced audio.

    updateLastAssistant(
      convId,
      accumulatedContent,
      toolCalls.length > 0 ? toolCalls : undefined,
      usage,
      telemetry,
      audioMeta,
      researchTraces.length > 0 ? researchTraces : undefined,
      researchSourcesByRef.size > 0 ? flushSources() : undefined,
    );
    clearTimer();
    resetStream();
    // Fork de Javi: la respuesta terminada se guarda en el servidor.
    useAppStore.getState().syncConversation(convId);
    useAppStore.getState().addLogEntry({
      timestamp: Date.now(), level: 'info', category: 'chat',
      message: `Response: ${accumulatedContent.length} chars`,
    });
    if (currentAbort === controller) currentAbort = null;

    // Research path updates session counters optimistically from the
    // `done` event's usage payload — re-fetching here would overwrite
    // it with a potentially stale snapshot if the server's research
    // telemetry hasn't been merged into /v1/savings yet.
    if (!deepResearch) {
      fetchSavings()
        .then((data) => useAppStore.getState().setSavings(data))
        .catch(() => {});
    }
  }
}

/** Hook de comodidad para los componentes. */
export function useChatSender() {
  return {
    sendUserMessage,
    editUserMessage,
    regenerateReply,
    stopStreaming,
  };
}
