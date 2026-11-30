/** Text helpers shared between the message renderer and voice output. */

/** Remove <think> reasoning blocks so they are neither shown nor spoken. */
export function stripThinkTags(text: string): string {
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>\s*/gi, '');
  cleaned = cleaned.replace(/^[\s\S]*?<\/think>\s*/i, '');
  return cleaned.trim();
}

/**
 * Fork de Javi: separa el razonamiento (`<think>…</think>`) de la respuesta para
 * mostrarlo plegado. `thinking` es true mientras el bloque sigue abierto.
 */
export function splitThink(text: string): { reasoning: string; answer: string; thinking: boolean } {
  const parts: string[] = [];
  let rest = text;
  // Plantillas que solo emiten el cierre: todo lo anterior es razonamiento.
  const lone = /^(?![\s\S]*<think>)([\s\S]*?)<\/think>\s*/i.exec(rest);
  if (lone) {
    parts.push(lone[1]);
    rest = rest.slice(lone[0].length);
  }
  rest = rest.replace(/<think>([\s\S]*?)<\/think>\s*/gi, (_m, inner: string) => {
    parts.push(inner);
    return '';
  });
  let thinking = false;
  const open = rest.search(/<think>/i);
  if (open !== -1) {
    parts.push(rest.slice(open + '<think>'.length));
    rest = rest.slice(0, open);
    thinking = true;
  }
  return {
    reasoning: parts.map((p) => p.trim()).filter(Boolean).join('\n\n'),
    answer: rest.trim(),
    thinking,
  };
}

/**
 * Turn a (usually markdown) answer into text that sounds right when read aloud: no emphasis
 * markers, heading hashes, list bullets, link syntax, bare URLs or emoji, code blocks replaced
 * by a short note, and a pause after lines that lack final punctuation.
 */
export function toSpeakableText(text: string): string {
  let t = stripThinkTags(text);
  t = t.replace(/```[\s\S]*?```/g, ' (code block omitted). ');
  t = t.replace(/`([^`]*)`/g, '$1');
  t = t.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  t = t.replace(/https?:\/\/\S+/g, '');
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, '');
  t = t.replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '');
  t = t.replace(/\*{1,3}|~~/g, '');
  t = t.replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '');
  t = t.replace(/[\p{Extended_Pictographic}️‍]/gu, '');
  const lines = t
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // Only separate multiple lines; a single line is spoken as written.
  const sentences =
    lines.length > 1 ? lines.map((l) => (/[.!?:;]$/.test(l) ? l : `${l}.`)) : lines;
  return sentences.join(' ').replace(/\s{2,}/g, ' ').trim();
}
