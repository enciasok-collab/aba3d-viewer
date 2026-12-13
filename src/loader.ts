// Lectura de archivos DICOM locales, agrupación por serie y orden espacial.
import { metaData } from '@cornerstonejs/core';
import dicomImageLoader from '@cornerstonejs/dicom-image-loader';

export interface SeriesInfo {
  uid: string;
  description: string;
  modality: string;
  imageIds: string[];
  rows: number;
  cols: number;
  /** Archivos DICOM de la serie (para guardar la copia en DATA). */
  files: File[];
}

export interface StudyInfo {
  patientName: string;
  patientId: string;
  studyDate: string;
  studyDescription: string;
  studyUID: string;
  series: SeriesInfo[];
}

const SKIP = /(^|[\\/])(DICOMDIR|LOCKFILE|VERSION)$|\.(txt|exe|dll|ini|inf|html?|xml|pdf|jpe?g|png|bmp|gif|js|css|json|ico|lnk|bat|cmd|zip|rar|7z|mp4|avi|nfo|log)$/i;

function v(n: any, key: string): any {
  const x = n?.[key];
  if (x === undefined || x === null) return undefined;
  if (Array.isArray(x)) return x.length === 1 ? x[0] : x;
  return x;
}
function str(x: any): string {
  if (x === undefined || x === null) return '';
  if (typeof x === 'object') {
    if ('Alphabetic' in x) return String(x.Alphabetic ?? '');
    return Array.isArray(x) ? x.join('\\') : '';
  }
  return String(x);
}
function arr(x: any): number[] | undefined {
  if (x === undefined || x === null) return undefined;
  const a = Array.isArray(x) ? x : String(x).split('\\');
  const n = a.map(Number);
  return n.every((q) => Number.isFinite(q)) ? n : undefined;
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      await fn(items[k]);
    }
  });
  await Promise.all(workers);
}

export async function readStudy(files: File[], onProgress: (f: number) => void): Promise<StudyInfo> {
  const { wadouri } = dicomImageLoader as any;
  const candidates = files.filter((f) => f.size > 132 && !SKIP.test((f as any).webkitRelativePath || f.name));
  const bySeries = new Map<string, { info: SeriesInfo; items: { id: string; pos?: number[]; iop?: number[]; inst: number }[] }>();
  let patientName = '', patientId = '', studyDate = '', studyDescription = '', studyUID = '';
  let done = 0;

  await pool(candidates, 6, async (file) => {
    try {
      const head = new Uint8Array(await file.slice(128, 132).arrayBuffer());
      const isPart10 = head[0] === 0x44 && head[1] === 0x49 && head[2] === 0x43 && head[3] === 0x4d; // "DICM"
      if (!isPart10) return;
      const imageId: string = wadouri.fileManager.add(file);
      const buf = await file.arrayBuffer();
      await dicomImageLoader.prefetchPart10Instance(imageId, buf);
      const n: any = metaData.get('naturalized', imageId);
      if (!n || !('PixelData' in n || n.PixelData !== undefined || n.FloatPixelData !== undefined)) {
        // sin pixeles (p. ej. informe estructurado): se ignora
        if (!n?.Rows) return;
      }
      const uid = str(v(n, 'SeriesInstanceUID')) || 'sin-serie';
      if (!patientName) {
        patientName = str(v(n, 'PatientName')).replace(/\^/g, ' ').trim();
        patientId = str(v(n, 'PatientID'));
        studyDate = str(v(n, 'StudyDate'));
        studyDescription = str(v(n, 'StudyDescription'));
        studyUID = str(v(n, 'StudyInstanceUID'));
      }
      let entry = bySeries.get(uid);
      if (!entry) {
        entry = {
          info: {
            uid,
            description: str(v(n, 'SeriesDescription')) || str(v(n, 'StudyDescription')) || 'Serie',
            modality: str(v(n, 'Modality')),
            imageIds: [],
            rows: Number(v(n, 'Rows')) || 0,
            cols: Number(v(n, 'Columns')) || 0,
            files: [],
          },
          items: [],
        };
        bySeries.set(uid, entry);
      }
      entry.info.files.push(file);
      const frames = Number(v(n, 'NumberOfFrames')) || 1;
      if (frames > 1) {
        // multiframe (algunos equipos exportan el volumen en un solo archivo)
        for (let f = 1; f <= frames; f++) {
          entry.items.push({ id: `${imageId}?frame=${f}`, inst: f });
        }
      } else {
        entry.items.push({
          id: imageId,
          pos: arr(v(n, 'ImagePositionPatient')),
          iop: arr(v(n, 'ImageOrientationPatient')),
          inst: Number(v(n, 'InstanceNumber')) || 0,
        });
      }
    } catch (e) {
      console.warn('No se pudo leer', file.name, e);
    } finally {
      onProgress(++done / candidates.length);
    }
  });

  const series: SeriesInfo[] = [];
  for (const { info, items } of bySeries.values()) {
    const ref = items.find((i) => i.iop && i.iop.length === 6)?.iop;
    if (ref && items.every((i) => i.pos)) {
      const [a, b, c, d, e, f] = ref;
      const nrm = [b * f - c * e, c * d - a * f, a * e - b * d];
      items.sort((p, q) =>
        (p.pos![0] * nrm[0] + p.pos![1] * nrm[1] + p.pos![2] * nrm[2]) -
        (q.pos![0] * nrm[0] + q.pos![1] * nrm[1] + q.pos![2] * nrm[2]));
    } else {
      items.sort((p, q) => p.inst - q.inst);
    }
    info.imageIds = items.map((i) => i.id);
    series.push(info);
  }
  series.sort((a, b) => b.imageIds.length - a.imageIds.length);
  return { patientName, patientId, studyDate, studyDescription, studyUID, series };
}

export function formatDate(d: string) {
  return /^\d{8}$/.test(d) ? `${d.slice(6, 8)}-${d.slice(4, 6)}-${d.slice(0, 4)}` : d;
}
