// Descomprime archivos .zip con estudios DICOM (en memoria, sin escribir nada al disco).
import { unzip } from 'fflate';

const NOISE = /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db)(\/|$)|\.(txt|exe|dll|ini|inf|html?|xml|pdf|jpe?g|png|bmp|gif|js|css|json|ico|lnk|bat|cmd|mp4|avi|log)$/i;

export const isZip = (f: File) => /\.zip$/i.test(f.name);

function unzipOne(buf: Uint8Array): Promise<Record<string, Uint8Array>> {
  return new Promise((res, rej) =>
    unzip(buf, { filter: (e) => e.originalSize > 132 && !NOISE.test(e.name) && !e.name.endsWith('/') }, (err, out) => (err ? rej(err) : res(out))));
}

/** Reemplaza cada .zip de la lista por los archivos que contiene. */
export async function expandZips(files: File[], onStep?: (txt: string) => void): Promise<File[]> {
  const out: File[] = [];
  for (const f of files) {
    if (!isZip(f)) { out.push(f); continue; }
    onStep?.(`Descomprimiendo ${f.name}…`);
    const entries = await unzipOne(new Uint8Array(await f.arrayBuffer()));
    for (const [name, data] of Object.entries(entries)) {
      out.push(new File([data], name.split('/').pop() || name));
    }
  }
  return out;
}
