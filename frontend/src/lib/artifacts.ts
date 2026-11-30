/**
 * Fork de Javi: artefactos al estilo de los Artifacts de Claude.
 *
 * Parser puro (sin React) que trocea la respuesta del asistente en segmentos de
 * texto y artefactos. Reconoce dos formas:
 *
 * - Explícita: `<artifact id="..." title="..." type="html|svg|mermaid|markdown|code"
 *   language="...">…</artifact>`, con los atributos en cualquier orden.
 * - Implícita: bloques ```html o ```svg grandes (más de 15 líneas, o que empiezan
 *   por `<!doctype`, `<html` o `<svg`).
 *
 * Mientras llega el streaming, un artefacto abierto sin cierre se marca con
 * `streaming: true`. `collectArtifacts` recorre la conversación y numera las
 * versiones: el mismo `id` en un mensaje posterior es una versión nueva.
 */
import { splitThink } from './message-text';

export type ArtifactType = 'html' | 'svg' | 'mermaid' | 'markdown' | 'code';

export const ARTIFACT_TYPES: readonly ArtifactType[] = ['html', 'svg', 'mermaid', 'markdown', 'code'];

export interface Artifact {
  id: string;
  title: string;
  type: ArtifactType;
  /** Lenguaje del código (solo relevante para `code`, aunque se conserva siempre). */
  language?: string;
  content: string;
  /** Abierto sin cierre: el modelo todavía lo está escribiendo. */
  streaming: boolean;
  /** Detectado a partir de un bloque de código, no de una etiqueta `<artifact>`. */
  implicit: boolean;
}

export type Segment = { kind: 'text'; text: string } | { kind: 'artifact'; artifact: Artifact };

export interface ParseOptions {
  /** Prefijo para los id de los artefactos implícitos o sin id (p. ej. el id del mensaje). */
  idPrefix?: string;
}

/** Líneas a partir de las que un bloque ```html/```svg se considera artefacto. */
export const IMPLICIT_MIN_LINES = 15;

const OPEN_TAG = /<artifact\b((?:\s+[\w:-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*>/gi;
const CLOSE_TAG = /<\/artifact\s*>/i;
const ATTR = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const FENCE_LINE = /^[ \t]{0,3}(`{3,}|~{3,})/gm;

function decodeEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Lee los atributos de una etiqueta de apertura; acepta comillas dobles, simples o sin comillas. */
export function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of raw.matchAll(ATTR)) {
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[m[1].toLowerCase()] = decodeEntities(value);
  }
  return attrs;
}

/** ¿Hay un bloque de código abierto (sin cerrar) en este texto? */
function insideOpenFence(text: string): boolean {
  let open: string | null = null;
  for (const m of text.matchAll(FENCE_LINE)) {
    const fence = m[1];
    if (open === null) open = fence;
    else if (fence[0] === open[0] && fence.length >= open.length) open = null;
  }
  return open !== null;
}

/** Quita el bloque ``` que algunos modelos meten dentro de la etiqueta `<artifact>`. */
function unwrapFence(content: string, streaming: boolean): { body: string; lang?: string } {
  const closed = /^\s*(`{3,}|~{3,})([\w+#.-]*)[^\n]*\n([\s\S]*?)\n?[ \t]*\1[ \t]*\s*$/.exec(content);
  if (closed) return { body: closed[3], lang: closed[2] || undefined };
  if (streaming) {
    const open = /^\s*(`{3,}|~{3,})([\w+#.-]*)[^\n]*\n([\s\S]*)$/.exec(content);
    if (open) return { body: open[3], lang: open[2] || undefined };
  }
  return { body: content };
}

/** Deduce el tipo cuando falta o no es válido. */
function inferType(content: string, language?: string): ArtifactType {
  const head = content.trimStart().slice(0, 200).toLowerCase();
  const lang = language?.toLowerCase();
  if (lang === 'html' || head.startsWith('<!doctype') || head.startsWith('<html')) return 'html';
  if (lang === 'svg' || head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    return 'svg';
  }
  if (lang === 'mermaid') return 'mermaid';
  if (lang === 'markdown' || lang === 'md') return 'markdown';
  return language ? 'code' : 'markdown';
}

const TYPE_TITLES: Record<ArtifactType, string> = {
  html: 'Página HTML',
  svg: 'Imagen SVG',
  mermaid: 'Diagrama',
  markdown: 'Documento',
  code: 'Código',
};

function htmlTitle(content: string): string | undefined {
  const m = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(content);
  const t = m?.[1].trim();
  return t ? decodeEntities(t) : undefined;
}

/** Quita el final de un `</artifact>` a medio llegar (`</arti`) mientras hay streaming. */
function trimPartialClose(content: string): string {
  const m = /<\/?[a-z]*$/i.exec(content);
  if (!m) return content;
  const tail = m[0].toLowerCase();
  return '</artifact'.startsWith(tail) ? content.slice(0, m.index) : content;
}

/** Quita un `<artifact` a medio llegar al final del texto (o del todo si ya tiene atributos). */
function splitPartialOpen(text: string): { text: string; partial?: string } {
  const idx = text.lastIndexOf('<');
  if (idx === -1) return { text };
  const tail = text.slice(idx);
  if (tail.includes('>')) return { text };
  const lower = tail.toLowerCase();
  if (lower.length >= 2 && '<artifact'.startsWith(lower)) return { text: text.slice(0, idx) };
  if (/^<artifact\s/i.test(tail)) return { text: text.slice(0, idx), partial: tail.slice('<artifact'.length) };
  return { text };
}

function trimContent(content: string): string {
  return content.replace(/^[ \t]*\r?\n/, '').replace(/\s+$/, '');
}

function buildExplicit(
  attrs: Record<string, string>,
  rawContent: string,
  streaming: boolean,
  fallbackId: string,
): Artifact {
  const { body, lang } = unwrapFence(trimContent(rawContent), streaming);
  const content = trimContent(body);
  const language = attrs.language || attrs.lang || lang || undefined;
  const declared = attrs.type?.toLowerCase() as ArtifactType | undefined;
  const type = declared && ARTIFACT_TYPES.includes(declared) ? declared : inferType(content, language);
  const title = attrs.title?.trim() || (type === 'html' ? htmlTitle(content) : undefined) || TYPE_TITLES[type];
  return {
    id: attrs.id?.trim() || fallbackId,
    title,
    type,
    ...(language ? { language } : {}),
    content,
    streaming,
    implicit: false,
  };
}

// Bloque ```html/```svg; el cierre es opcional para poder detectarlo en streaming.
const IMPLICIT_FENCE =
  /(^|\n)([ \t]{0,3})(`{3,}|~{3,})[ \t]*(html|svg)[ \t]*\r?\n([\s\S]*?)(?:(\r?\n[ \t]{0,3}\3[ \t]*)(?=\r?\n|$)|$)/gi;

function isBigMarkup(body: string): boolean {
  const lines = body.split('\n').length;
  if (lines > IMPLICIT_MIN_LINES) return true;
  return /^\s*(<!doctype|<html|<svg)/i.test(body);
}

/** Trocea un texto (sin etiquetas `<artifact>`) buscando artefactos implícitos. */
function splitImplicit(text: string, nextId: () => string, out: Segment[]): void {
  let last = 0;
  IMPLICIT_FENCE.lastIndex = 0;
  for (const m of text.matchAll(IMPLICIT_FENCE)) {
    const start = m.index + m[1].length;
    // Un ```html dentro de otro bloque de código no cuenta.
    if (insideOpenFence(text.slice(0, start))) continue;
    if (start < last) continue;
    const body = m[5];
    if (!isBigMarkup(body)) continue;
    const lang = m[4].toLowerCase();
    const type: ArtifactType = lang === 'svg' ? 'svg' : 'html';
    const content = body.replace(/\s+$/, '');
    pushText(out, text.slice(last, start));
    out.push({
      kind: 'artifact',
      artifact: {
        id: nextId(),
        title: (type === 'html' ? htmlTitle(content) : undefined) || TYPE_TITLES[type],
        type,
        language: lang,
        content,
        streaming: m[6] === undefined,
        implicit: true,
      },
    });
    last = m.index + m[0].length;
  }
  pushText(out, text.slice(last));
}

function pushText(out: Segment[], text: string): void {
  if (!text.trim()) return;
  const prev = out[out.length - 1];
  if (prev?.kind === 'text') prev.text += text;
  else out.push({ kind: 'text', text });
}

/**
 * Trocea el texto de una respuesta en segmentos ordenados de texto y artefactos.
 * Los segmentos de texto conservan su markdown tal cual (con los bordes en blanco recortados).
 */
export function parseArtifacts(text: string, options: ParseOptions = {}): Segment[] {
  const prefix = options.idPrefix ?? 'artefacto';
  let counter = 0;
  const nextId = () => `${prefix}-${++counter}`;

  const out: Segment[] = [];
  let cursor = 0;
  let textStart = 0;

  while (cursor <= text.length) {
    OPEN_TAG.lastIndex = cursor;
    const open = OPEN_TAG.exec(text);
    if (!open) break;
    cursor = open.index + open[0].length;
    // Una etiqueta dentro de un bloque de código es un ejemplo, no un artefacto.
    if (insideOpenFence(text.slice(textStart, open.index))) continue;

    splitImplicit(text.slice(textStart, open.index), nextId, out);
    const attrs = parseAttributes(open[1]);
    const rest = text.slice(cursor);
    const close = CLOSE_TAG.exec(rest);
    if (close) {
      out.push({ kind: 'artifact', artifact: buildExplicit(attrs, rest.slice(0, close.index), false, nextId()) });
      cursor += close.index + close[0].length;
      textStart = cursor;
    } else {
      out.push({ kind: 'artifact', artifact: buildExplicit(attrs, trimPartialClose(rest), true, nextId()) });
      textStart = cursor = text.length;
      break;
    }
  }

  if (textStart < text.length) {
    const tail = text.slice(textStart);
    const { text: clean, partial } = insideOpenFence(tail) ? { text: tail } : splitPartialOpen(tail);
    splitImplicit(clean, nextId, out);
    if (partial !== undefined) {
      // Etiqueta de apertura a medio llegar: tarjeta «Generando…» con lo que ya se sepa.
      const attrs = parseAttributes(partial.replace(/\s[\w:-]+\s*=\s*(["'])[^"']*$/, ''));
      out.push({ kind: 'artifact', artifact: buildExplicit(attrs, '', true, nextId()) });
    }
  }

  for (const seg of out) if (seg.kind === 'text') seg.text = seg.text.trim();
  return out;
}

/** ¿Contiene el texto algún artefacto? Atajo barato antes de trocear. */
export function hasArtifacts(segments: Segment[]): boolean {
  return segments.some((s) => s.kind === 'artifact');
}

/** Texto de la respuesta sin artefactos: lo que se copia y se lee en voz alta. */
export function textWithoutArtifacts(segments: Segment[]): string {
  return segments
    .filter((s): s is { kind: 'text'; text: string } => s.kind === 'text')
    .map((s) => s.text)
    .join('\n\n')
    .trim();
}

/** Atajo: quita los artefactos de un texto. */
export function stripArtifacts(text: string): string {
  return textWithoutArtifacts(parseArtifacts(text));
}

// ── Versionado entre mensajes ─────────────────────────────────────────

export interface ArtifactVersion extends Artifact {
  /** 1, 2, 3… según el orden de aparición en la conversación. */
  version: number;
  messageId: string;
  /** Posición del artefacto dentro de su mensaje (0, 1…). */
  ordinal: number;
}

export interface ArtifactIndex {
  /** Todas las versiones de cada artefacto, de la más antigua a la más reciente. */
  byId: Map<string, ArtifactVersion[]>;
  /** Los artefactos de cada mensaje, en orden, ya con su número de versión. */
  byMessage: Map<string, ArtifactVersion[]>;
}

export interface MessageLike {
  id: string;
  role: string;
  content: string;
}

/** Recorre la conversación y numera las versiones de cada artefacto por su `id`. */
export function collectArtifacts(messages: readonly MessageLike[]): ArtifactIndex {
  const byId = new Map<string, ArtifactVersion[]>();
  const byMessage = new Map<string, ArtifactVersion[]>();
  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.content || !mightContainArtifact(msg.content)) continue;
    const segments = parseArtifacts(splitThink(msg.content).answer, { idPrefix: msg.id });
    let ordinal = 0;
    const list: ArtifactVersion[] = [];
    for (const seg of segments) {
      if (seg.kind !== 'artifact') continue;
      const versions = byId.get(seg.artifact.id) ?? [];
      const entry: ArtifactVersion = {
        ...seg.artifact,
        version: versions.length + 1,
        messageId: msg.id,
        ordinal: ordinal++,
      };
      versions.push(entry);
      byId.set(seg.artifact.id, versions);
      list.push(entry);
    }
    if (list.length) byMessage.set(msg.id, list);
  }
  return { byId, byMessage };
}

/** Filtro rápido para no trocear mensajes que no pueden tener artefactos. */
export function mightContainArtifact(text: string): boolean {
  return /<artifact|```\s*(html|svg)|~~~\s*(html|svg)/i.test(text);
}

// ── Utilidades para el panel ──────────────────────────────────────────

const CODE_EXTENSIONS: Record<string, string> = {
  python: 'py',
  py: 'py',
  javascript: 'js',
  js: 'js',
  typescript: 'ts',
  ts: 'ts',
  tsx: 'tsx',
  jsx: 'jsx',
  json: 'json',
  css: 'css',
  scss: 'scss',
  html: 'html',
  xml: 'xml',
  svg: 'svg',
  bash: 'sh',
  sh: 'sh',
  shell: 'sh',
  zsh: 'sh',
  powershell: 'ps1',
  ps1: 'ps1',
  pwsh: 'ps1',
  bat: 'bat',
  cmd: 'bat',
  rust: 'rs',
  rs: 'rs',
  go: 'go',
  java: 'java',
  kotlin: 'kt',
  swift: 'swift',
  c: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  csharp: 'cs',
  'c#': 'cs',
  cs: 'cs',
  php: 'php',
  ruby: 'rb',
  rb: 'rb',
  lua: 'lua',
  sql: 'sql',
  yaml: 'yml',
  yml: 'yml',
  toml: 'toml',
  ini: 'ini',
  markdown: 'md',
  md: 'md',
  gdscript: 'gd',
  dart: 'dart',
  r: 'r',
  latex: 'tex',
  tex: 'tex',
  dockerfile: 'Dockerfile',
};

/** Extensión de archivo (sin punto) para descargar el artefacto. */
export function artifactExtension(artifact: Pick<Artifact, 'type' | 'language'>): string {
  switch (artifact.type) {
    case 'html':
      return 'html';
    case 'svg':
      return 'svg';
    case 'mermaid':
      return 'mmd';
    case 'markdown':
      return 'md';
    default:
      return CODE_EXTENSIONS[artifact.language?.toLowerCase() ?? ''] ?? 'txt';
  }
}

/** Nombre de archivo seguro a partir del título. */
export function artifactFileName(artifact: Pick<Artifact, 'type' | 'language' | 'title' | 'id'>): string {
  const ext = artifactExtension(artifact);
  if (ext === 'Dockerfile') return 'Dockerfile';
  const base =
    artifact.title
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || artifact.id.replace(/[^\w-]+/g, '-') || 'artefacto';
  return `${base}.${ext}`;
}

/** Etiqueta corta del tipo para tarjetas y cabeceras («Página HTML», «Código · python»…). */
export function artifactTypeLabel(artifact: Pick<Artifact, 'type' | 'language'>): string {
  if (artifact.type === 'code' && artifact.language) return `Código · ${artifact.language}`;
  return TYPE_TITLES[artifact.type];
}

/** Lenguaje para resaltar el código de un artefacto. */
export function artifactCodeLanguage(artifact: Pick<Artifact, 'type' | 'language'>): string {
  switch (artifact.type) {
    case 'html':
      return 'html';
    case 'svg':
      return 'xml';
    case 'markdown':
      return 'markdown';
    case 'mermaid':
      return 'plaintext';
    default:
      return artifact.language?.toLowerCase() || 'plaintext';
  }
}

/** Envuelve código en un bloque markdown con una valla más larga que cualquiera de dentro. */
export function fenceCode(code: string, language: string): string {
  const longest = Math.max(2, ...Array.from(code.matchAll(/`+/g), (m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${code}\n${fence}`;
}

/** Documento para el iframe de la vista previa de un SVG (o del SVG que genera mermaid). */
/**
 * Fork de Javi: CSP propia del iframe de vista previa. El srcdoc hereda la
 * CSP de la app (que deja conectar a cualquier web); con esto un artefacto
 * no puede enviar datos de la conversación fuera: ni fetch/XHR/WebSocket,
 * ni formularios, ni imágenes o recursos remotos (se permiten data: y blob:).
 */
export const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline' data:; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; " +
  "form-action 'none'; frame-src 'none'; base-uri 'none'";

export function withSandboxCsp(doc: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">`;
  // El meta debe ir dentro de <head> y antes de cualquier script; meterlo
  // antes del doctype pondría la página en modo quirks.
  if (/<head(\s[^>]*)?>/i.test(doc)) return doc.replace(/<head(\s[^>]*)?>/i, (m) => m + meta);
  if (/<html(\s[^>]*)?>/i.test(doc)) return doc.replace(/<html(\s[^>]*)?>/i, (m) => `${m}<head>${meta}</head>`);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(doc);
  if (doctype) return doctype[0] + `<head>${meta}</head>` + doc.slice(doctype[0].length);
  return `<head>${meta}</head>` + doc;
}

export function svgDocument(svg: string, background = '#ffffff'): string {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<style>html,body{margin:0;height:100%}body{display:flex;align-items:center;justify-content:center;' +
    `background:${background};padding:16px;box-sizing:border-box}` +
    'svg{max-width:100%;max-height:100%;height:auto}</style></head><body>' +
    svg +
    '</body></html>'
  );
}
