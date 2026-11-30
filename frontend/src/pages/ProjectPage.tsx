/**
 * Fork de Javi: página de un proyecto (como los Projects de Claude).
 *
 * Nombre e instrucciones editables, archivos de conocimiento (subir/borrar),
 * chats del proyecto y botón para empezar uno nuevo dentro de él.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  FileText,
  FolderOpen,
  Loader2,
  MessageSquare,
  Plus,
  Save,
  Trash2,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAppStore } from '../lib/store';
import {
  deleteProject,
  deleteProjectFile,
  formatBytes,
  getProject,
  listProjectFiles,
  updateProject,
  uploadProjectFile,
  type Project,
  type ProjectFile,
} from '../lib/projects-api';

const cardStyle = {
  background: 'var(--color-bg-secondary)',
  border: '1px solid var(--color-border)',
};

const inputStyle = {
  background: 'var(--color-input-bg, var(--color-bg))',
  border: '1px solid var(--color-border)',
  color: 'var(--color-text)',
};

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString('es-ES', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ProjectPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const conversations = useAppStore((s) => s.conversations);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const createConversation = useAppStore((s) => s.createConversation);
  const selectConversation = useAppStore((s) => s.selectConversation);
  const refreshProjects = useAppStore((s) => s.refreshProjects);

  const [project, setProject] = useState<Project | null>(null);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [name, setName] = useState('');
  const [instructions, setInstructions] = useState('');
  const [saving, setSaving] = useState(false);
  const [savingPrivate, setSavingPrivate] = useState(false);
  const [uploading, setUploading] = useState<string[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setNotFound(false);
    try {
      const [p, f] = await Promise.all([getProject(id), listProjectFiles(id)]);
      setProject(p);
      setName(p.name);
      setInstructions(p.instructions);
      setFiles(f);
    } catch {
      setProject(null);
      setNotFound(true);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  const chats = conversations.filter((c) => c.projectId === id);
  const dirty = !!project && (name !== project.name || instructions !== project.instructions);

  const save = async () => {
    if (!name.trim()) {
      toast.error('El proyecto necesita un nombre');
      return;
    }
    setSaving(true);
    try {
      const p = await updateProject(id, { name: name.trim(), instructions });
      setProject(p);
      setName(p.name);
      setInstructions(p.instructions);
      await refreshProjects();
      toast.success('Proyecto guardado');
    } catch (e) {
      toast.error(`No se pudo guardar: ${e instanceof Error ? e.message : e}`);
    } finally {
      setSaving(false);
    }
  };

  // Fork de Javi: la casilla de privado se guarda al momento.
  const togglePrivate = async (value: boolean) => {
    setSavingPrivate(true);
    try {
      const p = await updateProject(id, { private: value });
      setProject(p);
      await refreshProjects();
      toast.success(
        value
          ? 'Proyecto privado: nunca usará modelos en la nube'
          : 'El proyecto ya puede usar modelos en la nube',
      );
    } catch (e) {
      toast.error(`No se pudo guardar: ${e instanceof Error ? e.message : e}`);
    } finally {
      setSavingPrivate(false);
    }
  };

  const upload = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const picked = Array.from(list);
    setUploading((u) => [...u, ...picked.map((f) => f.name)]);
    for (const file of picked) {
      try {
        const added = await uploadProjectFile(id, file);
        setFiles((f) => [...f, added]);
        if (added.truncated) {
          toast(`${file.name}: solo se ha guardado el principio (archivo muy largo)`);
        }
      } catch (e) {
        toast.error(`${file.name}: ${e instanceof Error ? e.message : e}`);
      } finally {
        setUploading((u) => {
          const i = u.indexOf(file.name);
          return i === -1 ? u : [...u.slice(0, i), ...u.slice(i + 1)];
        });
      }
    }
    refreshProjects();
  };

  const removeFile = async (file: ProjectFile) => {
    try {
      await deleteProjectFile(id, file.id);
      setFiles((f) => f.filter((x) => x.id !== file.id));
      refreshProjects();
    } catch (e) {
      toast.error(`No se pudo borrar ${file.name}: ${e instanceof Error ? e.message : e}`);
    }
  };

  const removeProject = async () => {
    if (!project) return;
    if (!window.confirm(`¿Borrar el proyecto «${project.name}» y sus archivos? Los chats se conservan.`)) {
      return;
    }
    try {
      await deleteProject(id);
      await refreshProjects();
      navigate('/');
    } catch (e) {
      toast.error(`No se pudo borrar: ${e instanceof Error ? e.message : e}`);
    }
  };

  const newChat = () => {
    createConversation(selectedModel, id);
    navigate('/');
  };

  const openChat = (convId: string) => {
    selectConversation(convId);
    navigate('/');
  };

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ color: 'var(--color-text-tertiary)' }}>
        <Loader2 size={20} className="animate-spin" />
      </div>
    );
  }

  if (notFound || !project) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-sm" style={{ color: 'var(--color-text-secondary)' }}>
        No se ha encontrado el proyecto (o el servidor no responde).
        <button
          onClick={load}
          className="px-3 py-1.5 rounded-lg text-xs cursor-pointer"
          style={cardStyle}
        >
          Reintentar
        </button>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto px-6 py-10">
      <div className="max-w-4xl mx-auto w-full flex flex-col gap-6">
        <header className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <FolderOpen size={20} style={{ color: 'var(--color-accent)', flexShrink: 0 }} />
            <h1 className="text-lg font-semibold truncate" style={{ color: 'var(--color-text)' }}>
              {project.name}
            </h1>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={removeProject}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs cursor-pointer"
              style={{ ...cardStyle, color: 'var(--color-error)' }}
              title="Borrar proyecto"
            >
              <Trash2 size={14} />
              Borrar
            </button>
            <button
              onClick={newChat}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
              style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent, #fff)' }}
            >
              <Plus size={14} />
              Nuevo chat en este proyecto
            </button>
          </div>
        </header>

        {/* Nombre e instrucciones */}
        <section className="rounded-xl p-4 flex flex-col gap-3" style={cardStyle}>
          <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
            Nombre
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="px-3 py-2 rounded-lg text-sm outline-none"
              style={inputStyle}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
            Instrucciones
            <textarea
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              rows={6}
              placeholder="Cómo debe comportarse Artemisa en los chats de este proyecto: tono, formato, contexto…"
              className="px-3 py-2 rounded-lg text-sm outline-none resize-y"
              style={inputStyle}
            />
          </label>
          <label
            className="flex items-start gap-2 text-xs cursor-pointer"
            style={{ color: 'var(--color-text-secondary)' }}
          >
            <input
              type="checkbox"
              checked={!!project.private}
              disabled={savingPrivate}
              onChange={(e) => togglePrivate(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              Privado: nunca usar modelos en la nube
              <span className="block text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>
                En «auto» todo se responde con modelos locales y un modelo en la nube elegido a mano se rechaza.
              </span>
            </span>
          </label>
          <div className="flex items-center justify-between">
            <span className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>
              Actualizado: {formatDate(project.updated_at)}
            </span>
            <button
              onClick={save}
              disabled={!dirty || saving}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-50 disabled:cursor-default"
              style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent, #fff)' }}
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
              Guardar
            </button>
          </div>
        </section>

        {/* Archivos */}
        <section className="rounded-xl p-4 flex flex-col gap-3" style={cardStyle}>
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>
                Archivos de conocimiento
              </h2>
              <p className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>
                En cada pregunta se añaden los fragmentos más relevantes. Texto, código, PDF y DOCX.
              </p>
            </div>
            <button
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs cursor-pointer"
              style={{ ...cardStyle, color: 'var(--color-text)' }}
            >
              <Upload size={14} />
              Subir archivos
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                upload(e.target.files);
                e.target.value = '';
              }}
            />
          </div>
          {files.length === 0 && uploading.length === 0 ? (
            <div className="text-xs py-4 text-center" style={{ color: 'var(--color-text-tertiary)' }}>
              Todavía no hay archivos.
            </div>
          ) : (
            <ul className="flex flex-col gap-1">
              {files.map((f) => (
                <li
                  key={f.id}
                  className="group flex items-center gap-2 px-3 py-2 rounded-lg text-sm"
                  style={{ background: 'var(--color-bg-tertiary)' }}
                >
                  <FileText size={14} style={{ color: 'var(--color-text-tertiary)', flexShrink: 0 }} />
                  <span className="truncate flex-1" style={{ color: 'var(--color-text)' }} title={f.name}>
                    {f.name}
                  </span>
                  {f.truncated && (
                    <span className="text-[11px]" style={{ color: 'var(--color-accent-amber, var(--color-accent))' }}>
                      recortado
                    </span>
                  )}
                  <span className="text-[11px] shrink-0" style={{ color: 'var(--color-text-tertiary)' }}>
                    {formatBytes(f.size)}
                  </span>
                  <button
                    onClick={() => removeFile(f)}
                    className="p-1 rounded cursor-pointer opacity-60 group-hover:opacity-100"
                    style={{ color: 'var(--color-text-tertiary)' }}
                    onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--color-error)')}
                    onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--color-text-tertiary)')}
                    title="Borrar archivo"
                    aria-label={`Borrar ${f.name}`}
                  >
                    <Trash2 size={14} />
                  </button>
                </li>
              ))}
              {uploading.map((n, i) => (
                <li
                  key={`up-${i}-${n}`}
                  className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm"
                  style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text-tertiary)' }}
                >
                  <Loader2 size={14} className="animate-spin" />
                  <span className="truncate">{n}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Chats */}
        <section className="rounded-xl p-4 flex flex-col gap-3" style={cardStyle}>
          <h2 className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>
            Chats del proyecto
          </h2>
          {chats.length === 0 ? (
            <div className="text-xs py-4 text-center" style={{ color: 'var(--color-text-tertiary)' }}>
              Aún no hay chats. Empieza uno con «Nuevo chat en este proyecto».
            </div>
          ) : (
            <ul className="flex flex-col gap-1">
              {chats.map((c) => (
                <li key={c.id}>
                  <button
                    onClick={() => openChat(c.id)}
                    className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-left cursor-pointer transition-colors"
                    style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text)' }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--color-accent-subtle)')}
                    onMouseLeave={(e) => (e.currentTarget.style.background = 'var(--color-bg-tertiary)')}
                  >
                    <MessageSquare size={14} style={{ color: 'var(--color-text-tertiary)', flexShrink: 0 }} />
                    <span className="truncate flex-1">{c.title}</span>
                    <span className="text-[11px] shrink-0" style={{ color: 'var(--color-text-tertiary)' }}>
                      {formatDate(c.updatedAt)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
