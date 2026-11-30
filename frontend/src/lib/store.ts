import { create } from 'zustand';
import type {
  Conversation,
  ChatMessage,
  LiveEnergyMetrics,
  LogEntry,
  ModelInfo,
  MessageTelemetry,
  ResearchSearchTrace,
  ResearchSource,
  SavingsData,
  ServerInfo,
  StreamState,
  ToolCallInfo,
  TokenUsage,
} from '../types';
import type { ManagedAgent } from './api';
import { listProjects, type Project } from './projects-api';
import { isEmbedOnlyModel } from './model-capabilities';
import { serializeToolCallArguments } from './tool-call';
import {
  activePath,
  deepestLeaf,
  resolveLeafId,
  visibleMessages,
  withExplicitParents,
} from './branches';
import {
  flushSoon,
  markDirty,
  registerSyncHost,
  scheduleDelete,
  scheduleSync,
} from './conversation-sync';

export interface CachedConnector {
  connector_id: string;
  display_name: string;
  connected: boolean;
  chunks: number;
  auth_type: string;
}

export interface AgentEvent {
  type: string;
  timestamp: number;
  data: Record<string, unknown>;
}

// ── localStorage persistence ──────────────────────────────────────────

const CONVERSATIONS_KEY = 'openjarvis-conversations';
const SETTINGS_KEY = 'openjarvis-settings';
const OPTIN_KEY = 'openjarvis-optin';
const OPTIN_NAME_KEY = 'openjarvis-display-name';
const OPTIN_EMAIL_KEY = 'openjarvis-email';
const OPTIN_ANONID_KEY = 'openjarvis-anon-id';
const OPTIN_SEEN_KEY = 'openjarvis-optin-seen';

interface ConversationStore {
  version: 1;
  conversations: Record<string, Conversation>;
  activeId: string | null;
}

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function loadConversations(): ConversationStore {
  try {
    const raw = localStorage.getItem(CONVERSATIONS_KEY);
    if (!raw) return { version: 1, conversations: {}, activeId: null };
    const parsed = JSON.parse(raw);
    if (parsed.version === 1) {
      let repaired = false;
      for (const conversation of Object.values(parsed.conversations ?? {}) as Conversation[]) {
        for (const message of conversation.messages ?? []) {
          for (const toolCall of message.toolCalls ?? []) {
            const argumentsText = serializeToolCallArguments(toolCall.arguments);
            if (argumentsText !== toolCall.arguments) {
              toolCall.arguments = argumentsText;
              repaired = true;
            }
          }
        }
      }
      if (repaired) {
        try {
          localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(parsed));
        } catch {
          // Keep the repaired conversations usable in memory when storage is
          // read-only or full. A failed best-effort writeback must not make
          // otherwise readable conversation history disappear from the UI.
        }
      }
      return parsed;
    }
    return { version: 1, conversations: {}, activeId: null };
  } catch {
    return { version: 1, conversations: {}, activeId: null };
  }
}

function saveConversations(store: ConversationStore): void {
  try {
    localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(store));
    return;
  } catch (e) {
    if (!(e instanceof DOMException)) throw e;
  }
  // Fork de Javi: los documentos adjuntos pueden llenar localStorage. Si no
  // cabe, se quita su texto de los chats más antiguos (el adjunto sigue
  // listado) hasta que quepa; el chat activo es el último en perderlo.
  const copy: ConversationStore = { ...store, conversations: { ...store.conversations } };
  const byAge = Object.values(copy.conversations).sort((a, b) =>
    a.id === store.activeId ? 1 : b.id === store.activeId ? -1 : a.updatedAt - b.updatedAt,
  );
  for (const conv of byAge) {
    if (!conv.messages.some((m) => m.contextText)) continue;
    copy.conversations[conv.id] = {
      ...conv,
      messages: conv.messages.map(({ contextText: _drop, ...m }) => m),
    };
    try {
      localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(copy));
      return;
    } catch {
      // sigue con el siguiente
    }
  }
  console.warn('No hay espacio para guardar las conversaciones');
}

export type ThemeMode = 'light' | 'dark' | 'system';

interface Settings {
  theme: ThemeMode;
  apiUrl: string;
  // Local server API key (OPENJARVIS_API_KEY). Sent as a Bearer token on
  // /v1 + /api requests so a key-protected `jarvis serve` doesn't 401 the
  // frontend (#266). Empty = no auth header (keyless local default).
  apiKey: string;
  fontSize: 'small' | 'default' | 'large';
  defaultModel: string;
  defaultAgent: string;
  temperature: number;
  maxTokens: number;
  speechEnabled: boolean;
  voiceOutputEnabled: boolean;
  voiceAutoplay: boolean;
  // IANA time zone for dates in answers; '' = this device's zone.
  timeZone: string;
}

function loadSettings(): Settings {
  const defaults: Settings = {
    theme: 'dark',
    apiUrl: '',
    apiKey: '',
    fontSize: 'default',
    defaultModel: '',
    defaultAgent: '',
    temperature: 0.7,
    maxTokens: 4096,
    // Fork de Javi: voz activada de serie (micro, lectura y autolectura).
    speechEnabled: true,
    voiceOutputEnabled: true,
    voiceAutoplay: true,
    timeZone: '',
  };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaults;
    return { ...defaults, ...JSON.parse(raw) };
  } catch {
    return defaults;
  }
}

function saveSettings(settings: Settings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

// ── Store ─────────────────────────────────────────────────────────────

const INITIAL_STREAM: StreamState = {
  conversationId: null,
  isStreaming: false,
  phase: '',
  elapsedMs: 0,
  activeToolCalls: [],
  content: '',
};

interface AppState {
  // Conversations
  conversations: Conversation[];
  activeId: string | null;
  messages: ChatMessage[];
  streamState: StreamState;

  // Models & server
  models: ModelInfo[];
  modelsLoading: boolean;
  selectedModel: string;
  serverInfo: ServerInfo | null;
  savings: SavingsData | null;

  // Settings
  settings: Settings;

  // Command palette
  commandPaletteOpen: boolean;

  // Sidebar
  sidebarOpen: boolean;

  // System panel
  systemPanelOpen: boolean;

  // Opt-in sharing
  optInEnabled: boolean;
  optInDisplayName: string;
  optInEmail: string;
  optInAnonId: string;
  optInModalSeen: boolean;
  optInModalOpen: boolean;

  // Actions: conversations
  loadConversations: () => void;
  /** Fork de Javi: cambiar el título de un chat. */
  renameConversation: (id: string, title: string) => void;
  /** Fork de Javi: enseñar la rama que acaba en `leafId`. */
  switchBranch: (conversationId: string, leafId: string) => void;
  /**
   * Fork de Javi: abrir un chat en un mensaje concreto (resultado de una
   * búsqueda). Si el mensaje está en otra rama, se cambia a esa rama.
   */
  openConversationAt: (conversationId: string, messageId: string) => void;
  /** Mensaje que la vista debe enseñar y resaltar un momento. */
  focusMessage: { id: string; nonce: number } | null;
  clearFocusMessage: () => void;
  /** Fork de Javi: subir al servidor los cambios de un chat (al terminar una respuesta). */
  syncConversation: (id: string) => void;
  /** Fork de Javi: sustituir la caché local por lo que dice el servidor. */
  applyServerConversations: (convs: Record<string, Conversation>) => void;
  /**
   * Fork de Javi: borrar todos los chats (también en el servidor). Se niega
   * (devuelve false) mientras se genera una respuesta: hay que pararla antes.
   */
  clearAllConversations: () => boolean;
  /**
   * Fork de Javi: sustituye todo el historial (importar un JSON exportado).
   * Las conversaciones que desaparecen se borran también en el servidor y las
   * nuevas se suben. Devuelve false (sin tocar nada) si se está generando.
   */
  replaceAllConversations: (data: {
    version: 1;
    conversations: Record<string, Conversation>;
    activeId: string | null;
  }) => boolean;
  importOverlayConversation: () => Promise<void>;
  /** Fork de Javi: `projectId` crea el chat dentro de un proyecto. */
  createConversation: (model?: string, projectId?: string) => string;
  selectConversation: (id: string) => void;

  // Fork de Javi: proyectos (lista compartida por la barra lateral y la página).
  projects: Project[];
  refreshProjects: () => Promise<void>;
  deleteConversation: (id: string) => void;
  loadMessages: (conversationId: string | null) => void;
  /**
   * Añade un mensaje a la rama activa. Fork de Javi: si `message.parentId`
   * viene definido, el mensaje cuelga de ese padre (rama nueva al editar o
   * regenerar). En ambos casos pasa a ser la hoja activa.
   */
  addMessage: (conversationId: string, message: ChatMessage) => void;
  updateLastAssistant: (
    conversationId: string,
    content: string,
    toolCalls?: ToolCallInfo[],
    usage?: TokenUsage,
    telemetry?: MessageTelemetry,
    audio?: { url: string },
    researchTraces?: ResearchSearchTrace[],
    researchSources?: ResearchSource[],
  ) => void;
  setStreamState: (state: Partial<StreamState>) => void;
  resetStream: () => void;

  // Deep Research toggle
  deepResearch: boolean;
  setDeepResearch: (on: boolean) => void;

  // Actions: models & server
  setModels: (models: ModelInfo[]) => void;
  setModelsLoading: (loading: boolean) => void;
  setSelectedModel: (model: string) => void;
  setServerInfo: (info: ServerInfo | null) => void;
  setSavings: (data: SavingsData | null) => void;
  incrementSavings: (usage: TokenUsage) => void;

  // Live GPU metrics — streamed from /api/research system_metrics events.
  // When non-null, the System panel renders this instead of polled values
  // so Power (W) and Energy (kJ) update in real time during a research run.
  liveEnergy: LiveEnergyMetrics | null;
  setLiveEnergy: (data: LiveEnergyMetrics | null) => void;

  // Actions: settings
  updateSettings: (partial: Partial<Settings>) => void;

  // Actions: UI
  setCommandPaletteOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSystemPanel: () => void;
  setSystemPanelOpen: (open: boolean) => void;

  // Data sources (cached between visits to avoid empty-state flicker)
  cachedConnectors: CachedConnector[] | null;
  setCachedConnectors: (list: CachedConnector[] | null) => void;

  // Agents
  managedAgents: ManagedAgent[];
  managedAgentsLoading: boolean;
  selectedAgentId: string | null;

  // Actions: agents
  setManagedAgents: (agents: ManagedAgent[]) => void;
  setManagedAgentsLoading: (loading: boolean) => void;
  setSelectedAgentId: (id: string | null) => void;

  // Agent events (live stream)
  agentEvents: AgentEvent[];
  addAgentEvent: (event: AgentEvent) => void;
  clearAgentEvents: () => void;

  // Actions: opt-in sharing
  setOptIn: (enabled: boolean, displayName: string, email: string) => void;
  setOptInModalOpen: (open: boolean) => void;
  markOptInModalSeen: () => void;

  // Logs
  logEntries: LogEntry[];
  addLogEntry: (entry: LogEntry) => void;
  clearLogs: () => void;

  // Model loading
  modelLoading: boolean;
  setModelLoading: (loading: boolean) => void;
}

export const useAppStore = create<AppState>((set, get) => {
  const initial = loadConversations();
  const convList = Object.values(initial.conversations).sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );

  // Fork de Javi: la sincronización con el servidor lee y escribe la caché
  // local a través de estas funciones.
  const sortedList = (store: ConversationStore) =>
    Object.values(store.conversations).sort((a, b) => b.updatedAt - a.updatedAt);
  registerSyncHost({
    readLocal: () => loadConversations().conversations,
    streamingId: () => {
      const st = get().streamState;
      return st.isStreaming ? st.conversationId : null;
    },
    applyServerState: (convs) => get().applyServerConversations(convs),
  });

  return {
    conversations: convList,
    activeId: initial.activeId,
    messages:
      initial.activeId && initial.conversations[initial.activeId]
        ? visibleMessages(initial.conversations[initial.activeId])
        : [],
    focusMessage: null,
    streamState: INITIAL_STREAM,

    models: [],
    modelsLoading: true,
    selectedModel: '',
    serverInfo: null,
    savings: null,

    settings: loadSettings(),

    commandPaletteOpen: false,
    sidebarOpen: true,
    systemPanelOpen: true,

    optInEnabled: localStorage.getItem(OPTIN_KEY) === 'true',
    optInDisplayName: localStorage.getItem(OPTIN_NAME_KEY) || '',
    optInEmail: localStorage.getItem(OPTIN_EMAIL_KEY) || '',
    optInAnonId: localStorage.getItem(OPTIN_ANONID_KEY) || crypto.randomUUID(),
    optInModalSeen: localStorage.getItem(OPTIN_SEEN_KEY) === 'true',
    optInModalOpen: false,

    // ── Conversations ───────────────────────────────────────────────

    loadConversations: () => {
      const store = loadConversations();
      const active = store.activeId ? store.conversations[store.activeId] : undefined;
      set({
        conversations: Object.values(store.conversations).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        ),
        activeId: store.activeId,
        messages: active ? visibleMessages(active) : [],
      });
    },

    renameConversation: (id: string, title: string) => {
      const clean = title.trim();
      if (!clean) return;
      const store = loadConversations();
      const conv = store.conversations[id];
      if (!conv || conv.title === clean) return;
      conv.title = clean;
      saveConversations(store);
      set({ conversations: sortedList(store) });
      scheduleSync(id);
    },

    switchBranch: (conversationId: string, leafId: string) => {
      const st = get().streamState;
      if (st.isStreaming && st.conversationId === conversationId) return;
      const store = loadConversations();
      const conv = store.conversations[conversationId];
      if (!conv || !conv.messages.some((m) => m.id === leafId)) return;
      conv.activeLeafId = leafId;
      saveConversations(store);
      set({ conversations: sortedList(store) });
      if (get().activeId === conversationId) set({ messages: visibleMessages(conv) });
      scheduleSync(conversationId);
    },

    openConversationAt: (conversationId: string, messageId: string) => {
      get().selectConversation(conversationId);
      const store = loadConversations();
      const conv = store.conversations[conversationId];
      if (!conv) return;
      const onPath = visibleMessages(conv).some((m) => m.id === messageId);
      if (!onPath && conv.messages.some((m) => m.id === messageId)) {
        get().switchBranch(conversationId, deepestLeaf(conv.messages, messageId));
      }
      set({ focusMessage: { id: messageId, nonce: Date.now() } });
    },

    clearFocusMessage: () => set({ focusMessage: null }),

    syncConversation: (id: string) => {
      // La lista en memoria no se refresca con cada trozo de la respuesta;
      // al terminar sí, para que la búsqueda local y la exportación la vean.
      set({ conversations: sortedList(loadConversations()) });
      scheduleSync(id);
    },

    applyServerConversations: (convs: Record<string, Conversation>) => {
      const store = loadConversations();
      store.conversations = convs;
      if (!store.activeId || !convs[store.activeId]) {
        const latest = sortedList(store)[0];
        store.activeId = latest ? latest.id : null;
      }
      saveConversations(store);
      const active = store.activeId ? convs[store.activeId] : undefined;
      set({
        conversations: sortedList(store),
        activeId: store.activeId,
        messages: active ? visibleMessages(active) : [],
      });
    },

    clearAllConversations: () => {
      // Fork de Javi: con un stream en curso, su final volvería a escribir y
      // subir el chat borrado. Quien llama debe pararlo antes (stopStreaming).
      if (get().streamState.isStreaming) return false;
      const store = loadConversations();
      for (const id of Object.keys(store.conversations)) scheduleDelete(id);
      try {
        localStorage.removeItem(CONVERSATIONS_KEY);
      } catch {
        // nada
      }
      set({ conversations: [], activeId: null, messages: [] });
      return true;
    },

    replaceAllConversations: (data) => {
      if (get().streamState.isStreaming) return false;
      const before = loadConversations();
      const incoming = data.conversations ?? {};
      // Fork de Javi: lo que el JSON sustituye se borra también en el
      // servidor; si no, volvería en la siguiente sincronización.
      for (const id of Object.keys(before.conversations)) {
        if (!incoming[id]) scheduleDelete(id);
      }
      const activeId = data.activeId && incoming[data.activeId] ? data.activeId : null;
      saveConversations({ version: 1, conversations: incoming, activeId });
      get().loadConversations();
      for (const id of Object.keys(incoming)) scheduleSync(id);
      return true;
    },

    importOverlayConversation: async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const raw = await invoke<string>('get_overlay_conversation');
        if (!raw || raw === '[]') return;
        const overlay = JSON.parse(raw);
        if (!overlay.id || !overlay.messages?.length) return;
        const store = loadConversations();
        const existing = store.conversations[overlay.id];
        // Only update if the overlay has newer/more messages
        if (existing && existing.messages.length >= overlay.messages.length) return;
        // Track first use of overlay for this conversation
        if (!existing) {
          import('../lib/analytics').then(({ track }) => {
            track('feature_used', { feature_name: 'overlay' });
          });
        }
        store.conversations[overlay.id] = {
          id: overlay.id,
          title: overlay.title || 'Overlay chat',
          createdAt: overlay.createdAt || Date.now(),
          updatedAt: overlay.updatedAt || Date.now(),
          model: overlay.model || 'default',
          messages: overlay.messages,
        };
        saveConversations(store);
        set({
          conversations: Object.values(store.conversations).sort(
            (a, b) => b.updatedAt - a.updatedAt,
          ),
        });
        scheduleSync(overlay.id);
      } catch {
        // Overlay command unavailable (non-Tauri or no overlay data)
      }
    },

    createConversation: (model?: string, projectId?: string) => {
      const store = loadConversations();
      const conv: Conversation = {
        id: generateId(),
        title: 'New chat',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        model: model || get().selectedModel || 'default',
        messages: [],
        ...(projectId ? { projectId } : {}),
      };
      store.conversations[conv.id] = conv;
      store.activeId = conv.id;
      saveConversations(store);
      set({
        conversations: Object.values(store.conversations).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        ),
        activeId: conv.id,
        messages: [],
      });
      scheduleSync(conv.id);
      return conv.id;
    },

    projects: [],
    refreshProjects: async () => {
      try {
        set({ projects: await listProjects() });
      } catch {
        // Servidor sin arrancar o sin la ruta de proyectos: lista vacía.
      }
    },

    selectConversation: (id: string) => {
      const store = loadConversations();
      store.activeId = id;
      saveConversations(store);
      const conv = store.conversations[id];
      set({
        activeId: id,
        messages: conv ? visibleMessages(conv) : [],
      });
    },

    deleteConversation: (id: string) => {
      const streamState = get().streamState;
      if (streamState.isStreaming && streamState.conversationId === id) return;

      const store = loadConversations();
      delete store.conversations[id];
      if (store.activeId === id) {
        const remaining = Object.keys(store.conversations);
        store.activeId = remaining.length > 0 ? remaining[0] : null;
      }
      saveConversations(store);
      scheduleDelete(id);
      const convList = Object.values(store.conversations).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      const activeConv = store.activeId
        ? store.conversations[store.activeId]
        : null;
      set({
        conversations: convList,
        activeId: store.activeId,
        messages: activeConv ? visibleMessages(activeConv) : [],
      });
    },

    loadMessages: (conversationId: string | null) => {
      if (!conversationId) {
        set({ messages: [] });
        return;
      }
      const store = loadConversations();
      const conv = store.conversations[conversationId];
      set({ messages: conv ? visibleMessages(conv) : [] });
    },

    addMessage: (conversationId: string, message: ChatMessage) => {
      const store = loadConversations();
      const conv = store.conversations[conversationId];
      if (!conv) return;
      // Fork de Javi: ramas. El mensaje cuelga del padre indicado o, si no,
      // de la hoja activa, y pasa a ser la nueva hoja activa.
      const parentId =
        message.parentId !== undefined
          ? message.parentId
          : resolveLeafId(conv.messages, conv.activeLeafId);
      conv.messages = withExplicitParents(conv.messages);
      conv.messages.push({ ...message, parentId });
      conv.activeLeafId = message.id;
      conv.updatedAt = Date.now();
      if (message.role === 'user' && conv.title === 'New chat') {
        conv.title =
          message.content.slice(0, 50) +
          (message.content.length > 50 ? '...' : '');
      }
      saveConversations(store);
      scheduleSync(conversationId);
      const conversations = Object.values(store.conversations).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      if (get().activeId === conversationId) {
        set({ messages: visibleMessages(conv), conversations });
      } else {
        set({ conversations });
      }
    },

    updateLastAssistant: (
      conversationId: string,
      content: string,
      toolCalls?: ToolCallInfo[],
      usage?: TokenUsage,
      telemetry?: MessageTelemetry,
      audio?: { url: string },
      researchTraces?: ResearchSearchTrace[],
      researchSources?: ResearchSource[],
    ) => {
      const store = loadConversations();
      const conv = store.conversations[conversationId];
      if (!conv) return;
      // Fork de Javi: la última respuesta de la rama activa.
      const path = activePath(conv.messages, conv.activeLeafId);
      const lastMsg = path[path.length - 1];
      if (lastMsg && lastMsg.role === 'assistant') {
        lastMsg.content = content;
        if (toolCalls) lastMsg.toolCalls = toolCalls;
        if (usage) lastMsg.usage = usage;
        if (telemetry) lastMsg.telemetry = telemetry;
        if (audio) lastMsg.audio = audio;
        if (researchTraces) lastMsg.researchTraces = researchTraces;
        if (researchSources) lastMsg.researchSources = researchSources;
        conv.updatedAt = Date.now();
        saveConversations(store);
        // Se sube al terminar la respuesta (syncConversation); aquí solo se marca.
        markDirty(conversationId);
        if (get().activeId === conversationId) {
          set({ messages: visibleMessages(conv) });
        }
      }
    },

    setStreamState: (partial: Partial<StreamState>) => {
      set((s) => ({ streamState: { ...s.streamState, ...partial } }));
    },

    resetStream: () => {
      set({ streamState: INITIAL_STREAM });
      // Fork de Javi: lo que quedó pendiente mientras generaba, se sube ya.
      flushSoon();
    },

    // ── Deep Research ─────────────────────────────────────────────
    deepResearch: false,
    setDeepResearch: (on: boolean) => set({ deepResearch: on }),

    // ── Models & server ────────────────────────────────────────────

    setModels: (models: ModelInfo[]) =>
      set((state) => {
        // Ollama returns embed-only models (e.g. nomic-embed-text) in the
        // same list as chat models. Auto-picking models[0] selected the
        // embedder and every chat failed with HTTP 400 "does not support
        // chat". Prefer a real chat model for selection / fallback.
        const chatModels = models.filter((m) => !isEmbedOnlyModel(m.id));
        const preferred =
          (state.settings.defaultModel &&
            chatModels.some((m) => m.id === state.settings.defaultModel) &&
            state.settings.defaultModel) ||
          chatModels[0]?.id ||
          models.find((m) => !isEmbedOnlyModel(m.id))?.id ||
          '';

        const currentIsBad =
          !!state.selectedModel && isEmbedOnlyModel(state.selectedModel);
        const currentMissing =
          !!state.selectedModel &&
          !models.some((m) => m.id === state.selectedModel);

        if (!state.selectedModel || currentIsBad || currentMissing) {
          // Prefer a real chat model. If none exist, clear a bad/missing
          // selection rather than keeping an embed-only id that 400s on chat.
          return {
            models,
            selectedModel: preferred,
          };
        }
        return { models };
      }),
    setModelsLoading: (loading: boolean) => set({ modelsLoading: loading }),
    setSelectedModel: (model: string) => set({ selectedModel: model }),
    setServerInfo: (info: ServerInfo | null) => set({ serverInfo: info }),
    setSavings: (data: SavingsData | null) => set({ savings: data }),
    incrementSavings: (usage: TokenUsage) => {
      const cur = get().savings;
      const prompt = usage.prompt_tokens ?? 0;
      const completion = usage.completion_tokens ?? 0;
      const total = usage.total_tokens ?? prompt + completion;
      set({
        savings: {
          total_calls: (cur?.total_calls ?? 0) + 1,
          total_prompt_tokens: (cur?.total_prompt_tokens ?? 0) + prompt,
          total_completion_tokens: (cur?.total_completion_tokens ?? 0) + completion,
          total_tokens: (cur?.total_tokens ?? 0) + total,
          local_cost: cur?.local_cost ?? 0,
          per_provider: cur?.per_provider ?? [],
          token_counting_version: cur?.token_counting_version,
        },
      });
    },

    liveEnergy: null,
    setLiveEnergy: (data: LiveEnergyMetrics | null) => set({ liveEnergy: data }),

    cachedConnectors: null,
    setCachedConnectors: (list) => set({ cachedConnectors: list }),

    // ── Settings ───────────────────────────────────────────────────

    updateSettings: (partial: Partial<Settings>) => {
      const updated = { ...get().settings, ...partial };
      saveSettings(updated);
      set({ settings: updated });
    },

    // ── UI ──────────────────────────────────────────────────────────

    setCommandPaletteOpen: (open: boolean) => set({ commandPaletteOpen: open }),
    toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
    setSidebarOpen: (open: boolean) => set({ sidebarOpen: open }),
    toggleSystemPanel: () => set((s) => ({ systemPanelOpen: !s.systemPanelOpen })),
    setSystemPanelOpen: (open: boolean) => set({ systemPanelOpen: open }),

    // ── Agents ─────────────────────────────────────────────────────

    managedAgents: [],
    managedAgentsLoading: false,
    selectedAgentId: null,

    setManagedAgents: (agents) => set({ managedAgents: agents }),
    setManagedAgentsLoading: (loading) => set({ managedAgentsLoading: loading }),
    setSelectedAgentId: (id) => set({ selectedAgentId: id }),

    agentEvents: [],
    addAgentEvent: (event) => set((s) => ({
      agentEvents: [...s.agentEvents.slice(-99), event],
    })),
    clearAgentEvents: () => set({ agentEvents: [] }),

    // ── Logs ────────────────────────────────────────────────────────
    logEntries: [],
    addLogEntry: (entry) => set((s) => ({
      logEntries: [...s.logEntries.slice(-499), entry],
    })),
    clearLogs: () => set({ logEntries: [] }),

    // ── Model loading ───────────────────────────────────────────────
    modelLoading: false,
    setModelLoading: (loading) => set({ modelLoading: loading }),

    // ── Opt-in sharing ──────────────────────────────────────────────

    setOptIn: (enabled: boolean, displayName: string, email: string) => {
      const anonId = get().optInAnonId;
      localStorage.setItem(OPTIN_KEY, String(enabled));
      localStorage.setItem(OPTIN_NAME_KEY, displayName);
      localStorage.setItem(OPTIN_EMAIL_KEY, email);
      localStorage.setItem(OPTIN_ANONID_KEY, anonId);
      set({ optInEnabled: enabled, optInDisplayName: displayName, optInEmail: email });
    },
    setOptInModalOpen: (open: boolean) => set({ optInModalOpen: open }),
    markOptInModalSeen: () => {
      localStorage.setItem(OPTIN_SEEN_KEY, 'true');
      set({ optInModalSeen: true });
    },
  };
});

export { generateId };
