// Puente con la app de escritorio (Tauri). En el navegador estas funciones no hacen nada.
export const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

async function invoke<T>(cmd: string, args?: any, options?: any): Promise<T> {
  const core = await import('@tauri-apps/api/core');
  return core.invoke<T>(cmd, args, options);
}

/** Busca un estudio junto al ejecutable (modo pendrive) y lo devuelve como File[]. */
export async function autoloadFiles(onProgress: (f: number) => void): Promise<File[] | null> {
  if (!isDesktop) return null;
  try {
    const paths = await invoke<string[]>('autoload_paths');
    if (!paths?.length) return null;
    return await pathsToFiles(paths, onProgress);
  } catch (e) {
    console.warn('autoload', e);
    return null;
  }
}

/** Lee archivos soltados sobre la ventana (la app de escritorio entrega rutas). */
export async function droppedPathsToFiles(paths: string[], onProgress: (f: number) => void): Promise<File[]> {
  const expanded = await invoke<string[]>('expand_paths', { paths });
  return pathsToFiles(expanded, onProgress);
}

async function pathsToFiles(paths: string[], onProgress: (f: number) => void): Promise<File[]> {
  const out: File[] = [];
  let i = 0;
  const conc = 8;
  let done = 0;
  await Promise.all(
    Array.from({ length: conc }, async () => {
      while (i < paths.length) {
        const p = paths[i++];
        const buf = await invoke<ArrayBuffer>('read_file', { path: p });
        const name = p.split(/[\\/]/).pop() || 'archivo';
        out.push(new File([buf], name));
        onProgress(++done / paths.length);
      }
    }),
  );
  return out;
}

export async function onNativeDrop(cb: (paths: string[]) => void) {
  if (!isDesktop) return;
  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  await getCurrentWebview().onDragDropEvent((ev: any) => {
    if (ev.payload?.type === 'drop' && ev.payload.paths?.length) cb(ev.payload.paths);
  });
}

/** Guarda un PNG. En escritorio lo escribe en la carpeta Descargas y devuelve la ruta; en el navegador lo descarga. */
export async function saveCanvasPNG(canvas: HTMLCanvasElement, name: string): Promise<string | null> {
  const blob: Blob | null = await new Promise((res) => canvas.toBlob(res, 'image/png'));
  if (!blob) return null;
  if (isDesktop) {
    try {
      const buf = await blob.arrayBuffer();
      return await invoke<string>('save_image', buf as any, { headers: { 'x-name': name } } as any);
    } catch (e) { console.warn('save_image', e); return null; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return 'Descargas';
}

/** Cierra el programa. */
export async function quitApp() {
  if (isDesktop) { try { await invoke('exit_app'); return; } catch (e) { console.warn(e); } }
  window.close();
}

/** Guarda el diagnóstico como texto en Descargas (solo escritorio). */
export async function saveDiagnostic(text: string): Promise<string | null> {
  if (!isDesktop) return null;
  try {
    const buf = new TextEncoder().encode(text).buffer;
    return await invoke<string>('save_text', buf as any, { headers: { 'x-name': 'd' } } as any);
  } catch (e) { console.warn('save_text', e); return null; }
}

// ------------------------------------------------------------------ archivo de exámenes (C:\DATA)
export interface ExamMeta {
  id: string;
  key: string;            // StudyInstanceUID|SeriesInstanceUID
  patientName: string;
  patientId: string;
  studyDate: string;
  studyDescription: string;
  series: string;
  files: number;
  savedAt: string;
  complete: boolean;
}

export async function dataInfo(): Promise<{ enabled: boolean; root: string }> {
  if (!isDesktop) return { enabled: false, root: '' };
  try { return await invoke('data_info'); } catch { return { enabled: false, root: '' }; }
}
export async function dataList(): Promise<ExamMeta[]> {
  if (!isDesktop) return [];
  try { return await invoke<ExamMeta[]>('data_list'); } catch (e) { console.warn('data_list', e); return []; }
}
export async function dataWrite(id: string, name: string, data: ArrayBuffer | Uint8Array | string) {
  const body = typeof data === 'string' ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
  await invoke('data_write', body as any, { headers: { 'x-id': id, 'x-name': name } } as any);
}
export async function dataReadText(id: string, name: 'aba3d.json' | 'medidas.json'): Promise<string | null> {
  try { return await invoke<string>('data_read_text', { id, name }); } catch { return null; }
}
export async function dataDelete(id: string) { await invoke('data_delete', { id }); }
/** Carga como File[] los DICOM de un examen guardado. */
export async function dataFiles(id: string, onProgress: (f: number) => void): Promise<File[]> {
  const paths = await invoke<string[]>('data_files', { id });
  return pathsToFiles(paths, onProgress);
}
