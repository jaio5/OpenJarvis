/**
 * Fork de Javi: cliente de la API de proyectos (`/v1/projects`).
 *
 * Un proyecto tiene nombre, instrucciones y archivos de conocimiento. Los
 * chats del proyecto mandan `project_id` y el servidor añade las
 * instrucciones y los fragmentos relevantes al mensaje de sistema.
 */
import { apiFetch } from './api';

export interface Project {
  id: string;
  name: string;
  instructions: string;
  /** Fork de Javi: privado = «auto» nunca usa modelos en la nube. */
  private?: boolean;
  /** Milisegundos desde epoch. */
  created_at: number;
  updated_at: number;
  file_count: number;
}

export interface ProjectFile {
  id: string;
  project_id: string;
  name: string;
  /** Bytes del archivo subido. */
  size: number;
  /** Caracteres de texto extraídos. */
  chars: number;
  chunks: number;
  truncated: boolean;
  created_at: number;
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { detail?: string }).detail || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export async function listProjects(): Promise<Project[]> {
  const data = await json<{ projects: Project[] }>(await apiFetch('/v1/projects'));
  return data.projects;
}

export async function getProject(id: string): Promise<Project> {
  return json<Project>(await apiFetch(`/v1/projects/${encodeURIComponent(id)}`));
}

export async function createProject(name: string, instructions = ''): Promise<Project> {
  return json<Project>(
    await apiFetch('/v1/projects', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ name, instructions }),
    }),
  );
}

export async function updateProject(
  id: string,
  changes: { name?: string; instructions?: string; private?: boolean },
): Promise<Project> {
  return json<Project>(
    await apiFetch(`/v1/projects/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify(changes),
    }),
  );
}

export async function deleteProject(id: string): Promise<void> {
  await json(await apiFetch(`/v1/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}

export async function listProjectFiles(id: string): Promise<ProjectFile[]> {
  const data = await json<{ files: ProjectFile[] }>(
    await apiFetch(`/v1/projects/${encodeURIComponent(id)}/files`),
  );
  return data.files;
}

export async function uploadProjectFile(id: string, file: File): Promise<ProjectFile> {
  const form = new FormData();
  form.append('file', file, file.name);
  return json<ProjectFile>(
    await apiFetch(`/v1/projects/${encodeURIComponent(id)}/files`, {
      method: 'POST',
      body: form,
    }),
  );
}

export async function deleteProjectFile(id: string, fileId: string): Promise<void> {
  await json(
    await apiFetch(
      `/v1/projects/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}`,
      { method: 'DELETE' },
    ),
  );
}

/** Tamaño legible: 532 B, 12,4 KB, 3,1 MB. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toLocaleString('es-ES', { maximumFractionDigits: 1 })} KB`;
  return `${(kb / 1024).toLocaleString('es-ES', { maximumFractionDigits: 1 })} MB`;
}
