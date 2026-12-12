// Estadística del volumen y ventanas de contraste (VOI) robustas para CBCT.
// Muchos equipos exportan valores grises crudos (no HU) sin ventana en el DICOM:
// una ventana basada en min/max deja la imagen lavada, por eso se usan percentiles.

export interface VolStats {
  min: number;
  max: number;
  hu: boolean; // ¿escala tipo Hounsfield? (aire cerca de -1000)
  p: (q: number) => number; // percentil 0..1
}
export interface VOI { lower: number; upper: number }

export function computeStats(data: ArrayLike<number>): VolStats {
  const n = data.length;
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < n; i++) { const v = data[i]; if (v < min) min = v; if (v > max) max = v; }
  const step = Math.max(1, Math.floor(n / 600_000));
  const sample = new Float32Array(Math.ceil(n / step));
  let m = 0;
  for (let i = 0; i < n; i += step) sample[m++] = data[i];
  const sorted = sample.subarray(0, m).sort();
  const p = (q: number) => sorted[Math.max(0, Math.min(m - 1, Math.floor(q * m)))];
  return { min, max, hu: p(0.02) < -300, p };
}

function ensureSpan(v: VOI, s: VolStats): VOI {
  const minSpan = Math.max(1, (s.max - s.min) * 0.01);
  if (v.upper - v.lower < minSpan) v.upper = v.lower + minSpan;
  return v;
}

export type PresetName = 'auto' | 'dental' | 'bone' | 'soft';

export function presetVOI(name: PresetName, s: VolStats): VOI {
  if (s.hu) {
    switch (name) {
      case 'dental': return ensureSpan({ lower: -300, upper: Math.min(3500, Math.max(1500, s.p(0.998))) }, s);
      case 'bone': return { lower: -200, upper: 1800 };
      case 'soft': return { lower: -160, upper: 240 };
      default: return ensureSpan({ lower: -500, upper: Math.min(3500, Math.max(1500, s.p(0.997))) }, s);
    }
  }
  // Valores crudos: todo relativo a percentiles del propio estudio
  switch (name) {
    case 'dental': return ensureSpan({ lower: s.p(0.40), upper: s.p(0.998) }, s);
    case 'bone': return ensureSpan({ lower: s.p(0.60), upper: s.p(0.996) }, s);
    case 'soft': return ensureSpan({ lower: s.p(0.25), upper: s.p(0.85) }, s);
    default: return ensureSpan({ lower: s.p(0.30), upper: s.p(0.995) }, s);
  }
}

/** Matriz 3×3 de nitidez (unsharp suave) para feConvolveMatrix. */
export function sharpenKernel(a: number): string {
  return `0 ${-a} 0 ${-a} ${1 + 4 * a} ${-a} 0 ${-a} 0`;
}
