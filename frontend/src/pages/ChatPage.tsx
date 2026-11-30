import { useEffect, useRef } from 'react';
import { ChatArea } from '../components/Chat/ChatArea';
import { SystemPanel } from '../components/Chat/SystemPanel';
import { ArtifactPanel } from '../components/Chat/ArtifactPanel';
import { useAppStore } from '../lib/store';
import { useArtifactStore } from '../lib/artifact-store';
import { useArtifactIndex } from '../lib/artifact-index';

/**
 * Fork de Javi: abre el panel de artefactos en cuanto el modelo empieza a
 * escribir uno nuevo (una sola vez por artefacto, para no reabrirlo si Javi lo cierra).
 */
function useAutoOpenArtifacts() {
  const streaming = useAppStore(
    (s) => s.streamState.isStreaming && s.streamState.conversationId === s.activeId,
  );
  const messages = useAppStore((s) => s.messages);
  const index = useArtifactIndex();
  const autoOpened = useRef(new Set<string>());

  useEffect(() => {
    if (!streaming) return;
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'assistant') return;
    const live = index.byMessage.get(last.id)?.find((a) => a.streaming);
    if (!live) return;
    const key = `${last.id}:${live.ordinal}`;
    if (autoOpened.current.has(key)) return;
    autoOpened.current.add(key);
    useArtifactStore.getState().open(live.id, null);
  }, [streaming, messages, index]);
}

export function ChatPage() {
  const systemPanelOpen = useAppStore((s) => s.systemPanelOpen);
  const activeId = useAppStore((s) => s.activeId);
  const artifactOpen = useArtifactStore((s) => s.openId !== null);
  const closeArtifact = useArtifactStore((s) => s.close);

  // Fork de Javi: al cambiar de conversación el panel de artefactos se cierra.
  useEffect(() => {
    closeArtifact();
  }, [activeId, closeArtifact]);

  useAutoOpenArtifacts();

  return (
    <div className="flex h-full overflow-hidden">
      <div className="flex-1 min-w-0">
        <ChatArea />
      </div>
      {/* Fork de Javi: el chat se encoge para dejar sitio al panel de artefactos.
          Mientras está abierto se oculta el panel de sistema para no dejar el chat sin ancho. */}
      {artifactOpen && <ArtifactPanel />}
      {systemPanelOpen && !artifactOpen && <SystemPanel />}
    </div>
  );
}
