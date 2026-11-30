import { describe, expect, it } from 'vitest';
import {
  artifactExtension,
  artifactFileName,
  collectArtifacts,
  fenceCode,
  parseArtifacts,
  parseAttributes,
  stripArtifacts,
  textWithoutArtifacts,
  type Artifact,
  type Segment,
} from './artifacts';

function artifacts(segments: Segment[]): Artifact[] {
  return segments.flatMap((s) => (s.kind === 'artifact' ? [s.artifact] : []));
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `<p>${i}</p>`).join('\n');

describe('parseArtifacts: etiquetas explícitas', () => {
  it('splits text and artifact segments in order', () => {
    const segs = parseArtifacts(
      'Aquí la tienes:\n\n<artifact id="web" title="Mi web" type="html">\n<h1>Hola</h1>\n</artifact>\n\n¿Algo más?',
    );
    expect(segs).toEqual([
      { kind: 'text', text: 'Aquí la tienes:' },
      {
        kind: 'artifact',
        artifact: {
          id: 'web',
          title: 'Mi web',
          type: 'html',
          content: '<h1>Hola</h1>',
          streaming: false,
          implicit: false,
        },
      },
      { kind: 'text', text: '¿Algo más?' },
    ]);
  });

  it('accepts attributes in any order and quoting style', () => {
    const [a] = artifacts(
      parseArtifacts(`<artifact language='python' type="code" title="Script" id=calc>print(1)</artifact>`),
    );
    expect(a).toMatchObject({ id: 'calc', title: 'Script', type: 'code', language: 'python', content: 'print(1)' });
  });

  it('decodes entities in attributes', () => {
    expect(parseAttributes(' title="A &amp; B &quot;C&quot;"')).toEqual({ title: 'A & B "C"' });
  });

  it('marks an unclosed artifact as streaming', () => {
    const segs = parseArtifacts('Va:\n<artifact id="d" type="mermaid" title="Flujo">\ngraph TD\n  A-->B\n</arti');
    expect(segs[0]).toEqual({ kind: 'text', text: 'Va:' });
    expect(artifacts(segs)[0]).toMatchObject({ id: 'd', streaming: true, content: 'graph TD\n  A-->B' });
  });

  it('shows a streaming card while the opening tag is still arriving', () => {
    const segs = parseArtifacts('Un momento.\n<artifact id="x" title="Pág');
    expect(segs[0]).toEqual({ kind: 'text', text: 'Un momento.' });
    expect(artifacts(segs)[0]).toMatchObject({ id: 'x', streaming: true, content: '' });
    // Solo «<art» todavía: se oculta del texto sin crear tarjeta.
    expect(parseArtifacts('Hola <art')).toEqual([{ kind: 'text', text: 'Hola' }]);
  });

  it('unwraps a code fence placed inside the tag', () => {
    const [a] = artifacts(parseArtifacts('<artifact id="p" title="P">\n```python\nx = 1\n```\n</artifact>'));
    expect(a).toMatchObject({ type: 'code', language: 'python', content: 'x = 1' });
  });

  it('infers a missing or invalid type', () => {
    const [svg, html, md] = artifacts(
      parseArtifacts(
        '<artifact id="a"><svg viewBox="0 0 1 1"></svg></artifact>' +
          '<artifact id="b" type="web"><!doctype html><title>Panel</title></artifact>' +
          '<artifact id="c"># Notas</artifact>',
      ),
    );
    expect(svg.type).toBe('svg');
    expect(html).toMatchObject({ type: 'html', title: 'Panel' });
    expect(md).toMatchObject({ type: 'markdown', title: 'Documento' });
  });

  it('ignores tags shown as examples inside code blocks', () => {
    const text = 'Formato:\n\n```xml\n<artifact id="x" type="html">…</artifact>\n```';
    expect(artifacts(parseArtifacts(text))).toEqual([]);
  });

  it('leaves plain answers untouched', () => {
    expect(parseArtifacts('Solo **texto**')).toEqual([{ kind: 'text', text: 'Solo **texto**' }]);
    expect(parseArtifacts('')).toEqual([]);
  });
});

describe('parseArtifacts: artefactos implícitos', () => {
  it('turns big html code blocks into artifacts', () => {
    const segs = parseArtifacts(`Toma:\n\n\`\`\`html\n${lines(16)}\n\`\`\`\n\nListo.`, { idPrefix: 'm1' });
    expect(segs.map((s) => s.kind)).toEqual(['text', 'artifact', 'text']);
    expect(artifacts(segs)[0]).toMatchObject({ id: 'm1-1', type: 'html', implicit: true, streaming: false });
  });

  it('accepts short blocks that start like a full document', () => {
    const [svg] = artifacts(parseArtifacts('```svg\n<svg viewBox="0 0 10 10"><circle r="4"/></svg>\n```'));
    expect(svg).toMatchObject({ type: 'svg', title: 'Imagen SVG' });
    const [html] = artifacts(parseArtifacts('```html\n<!DOCTYPE html>\n<title>Reloj</title>\n```'));
    expect(html).toMatchObject({ type: 'html', title: 'Reloj' });
  });

  it('keeps small snippets as normal code blocks', () => {
    const text = '```html\n<b>hola</b>\n```';
    expect(parseArtifacts(text)).toEqual([{ kind: 'text', text }]);
  });

  it('detects an unclosed implicit block while streaming', () => {
    const [a] = artifacts(parseArtifacts('```html\n<!doctype html>\n<body>'));
    expect(a).toMatchObject({ streaming: true, content: '<!doctype html>\n<body>' });
  });
});

describe('texto sin artefactos', () => {
  it('joins the remaining text for copy and speech', () => {
    const text = 'Antes.\n<artifact id="a" type="markdown">x</artifact>\nDespués.';
    expect(textWithoutArtifacts(parseArtifacts(text))).toBe('Antes.\n\nDespués.');
    expect(stripArtifacts(text)).toBe('Antes.\n\nDespués.');
  });
});

describe('collectArtifacts: versiones', () => {
  it('numbers versions of the same id across messages', () => {
    const index = collectArtifacts([
      { id: 'u1', role: 'user', content: '<artifact id="web">no cuenta</artifact>' },
      { id: 'a1', role: 'assistant', content: '<artifact id="web" type="html">v1</artifact>' },
      { id: 'a2', role: 'assistant', content: 'Nada' },
      {
        id: 'a3',
        role: 'assistant',
        content: '<think>pensando <artifact id="web">no</artifact></think>Nueva:\n<artifact id="web" type="html">v2</artifact>',
      },
    ]);
    const web = index.byId.get('web')!;
    expect(web.map((v) => [v.version, v.messageId, v.content])).toEqual([
      [1, 'a1', 'v1'],
      [2, 'a3', 'v2'],
    ]);
    expect(index.byMessage.get('a3')?.[0]).toMatchObject({ version: 2, ordinal: 0 });
    expect(index.byMessage.has('a2')).toBe(false);
  });

  it('keeps implicit artifacts of different messages apart', () => {
    const block = '```svg\n<svg></svg>\n```';
    const index = collectArtifacts([
      { id: 'a1', role: 'assistant', content: block },
      { id: 'a2', role: 'assistant', content: block },
    ]);
    expect([...index.byId.keys()]).toEqual(['a1-1', 'a2-1']);
  });
});

describe('utilidades', () => {
  it('picks the right download extension', () => {
    expect(artifactExtension({ type: 'html' })).toBe('html');
    expect(artifactExtension({ type: 'mermaid' })).toBe('mmd');
    expect(artifactExtension({ type: 'code', language: 'Python' })).toBe('py');
    expect(artifactExtension({ type: 'code', language: 'rarolang' })).toBe('txt');
    expect(artifactFileName({ type: 'markdown', title: 'Guía rápida: España', id: 'g' })).toBe(
      'guia-rapida-espana.md',
    );
  });

  it('uses a fence longer than any inside the code', () => {
    expect(fenceCode('a ```` b', 'md')).toBe('`````md\na ```` b\n`````');
  });
});

describe('withSandboxCsp (fork de Javi)', () => {
  it('inserta la CSP dentro de <head> sin romper el doctype', async () => {
    const { withSandboxCsp, PREVIEW_CSP } = await import('./artifacts');
    const out = withSandboxCsp('<!doctype html><html><head><title>x</title></head><body></body></html>');
    expect(out.startsWith('<!doctype html><html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(out).toContain(PREVIEW_CSP);
    expect(withSandboxCsp('<p>hola</p>')).toMatch(/^<head><meta http-equiv="Content-Security-Policy"/);
    expect(PREVIEW_CSP).toContain("connect-src 'none'");
  });
});
