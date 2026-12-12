// Puente con la app de escritorio (Tauri). En el navegador estas funciones no hacen nada.
export const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const core = await import('@tauri-apps/api/core');
  return core.invoke<T>(cmd, args);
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
