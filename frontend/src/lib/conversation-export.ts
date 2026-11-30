/**
 * Fork de Javi: exportar una conversación a Markdown.
 *
 * Se exporta la rama visible (lo que se ve en pantalla). Los adjuntos van
 * como lista y el razonamiento del modelo plegado en `<details>`. Los
 * artefactos se quedan tal cual (son bloques de texto dentro de la respuesta).
 */
import type { AttachmentMeta, ChatMessage, Conversation } from '../types';
import { visibleMessages } from './branches';
import { splitThink } from './message-text';
import { formatBytes } from './attachments';

const USER_LABEL = 'Tú';
const ASSISTANT_LABEL = 'Artemisa';

function formatDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function attachmentLine(a: AttachmentMeta): string {
  const kind = a.kind === 'image' ? 'imagen' : 'archivo';
  const extra = [kind, formatBytes(a.size)];
  if (a.truncated) extra.push('recortado');
  return `- ${a.name} (${extra.join(', ')})`;
}

function messageToMarkdown(m: ChatMessage): string {
  const parts: string[] = [];
  parts.push(`### ${m.role === 'user' ? USER_LABEL : ASSISTANT_LABEL}`);
  if (m.attachments?.length) {
    parts.push(['**Adjuntos:**', ...m.attachments.map(attachmentLine)].join('\n'));
  }
  if (m.role === 'assistant') {
    const { reasoning, answer } = splitThink(m.content);
    if (m.toolCalls?.length) {
      parts.push(
        ['**Herramientas:**', ...m.toolCalls.map((t) => `- ${t.tool} (${t.status === 'error' ? 'error' : 'ok'})`)].join('\n'),
      );
    }
    if (reasoning) {
      parts.push(`<details>\n<summary>Razonamiento</summary>\n\n${reasoning}\n\n</details>`);
    }
    if (answer) parts.push(answer);
  } else if (m.content) {
    parts.push(m.content);
  }
  return parts.join('\n\n');
}

/** Markdown de la rama visible de la conversación. */
export function conversationToMarkdown(conv: Conversation): string {
  const header = [
    `# ${conv.title || 'Chat'}`,
    '',
    `- Creado: ${formatDate(conv.createdAt)}`,
    `- Actualizado: ${formatDate(conv.updatedAt)}`,
    `- Modelo: ${conv.model}`,
  ].join('\n');
  const body = visibleMessages(conv).map(messageToMarkdown);
  return [header, ...body].join('\n\n---\n\n') + '\n';
}

/** Nombre de archivo seguro a partir del título. */
export function exportFileName(conv: Pick<Conversation, 'title'>): string {
  const base = (conv.title || 'chat')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60)
    .toLowerCase();
  return `${base || 'chat'}.md`;
}

/** Descarga la conversación como archivo .md (solo en el navegador). */
export function downloadConversationMarkdown(conv: Conversation): void {
  const blob = new Blob([conversationToMarkdown(conv)], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = exportFileName(conv);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
