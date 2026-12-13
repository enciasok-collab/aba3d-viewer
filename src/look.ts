// Apariencia de las imágenes: inversión y colores por densidad (para cortes, panorámica y modo seguro).
export const look = { invert: false, color: 'gray' as 'gray' | 'density' };

// de menos a más denso: aire/negro → azul → verde azulado → verde → amarillo → naranjo → blanco
export const STOPS: number[][] = [
  [0.00, 0.02, 0.02, 0.18],
  [0.20, 0.05, 0.20, 0.80],
  [0.38, 0.05, 0.65, 0.72],
  [0.55, 0.20, 0.82, 0.25],
  [0.72, 0.98, 0.86, 0.15],
  [0.88, 0.96, 0.42, 0.10],
  [1.00, 1.00, 1.00, 1.00],
];

function sample(t: number): [number, number, number] {
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < STOPS.length; i++) {
    if (t <= STOPS[i][0]) {
      const a = STOPS[i - 1], b = STOPS[i], u = (t - a[0]) / (b[0] - a[0] || 1);
      return [a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u, a[3] + (b[3] - a[3]) * u];
    }
  }
  const l = STOPS[STOPS.length - 1];
  return [l[1], l[2], l[3]];
}

/** Tabla de 256 colores según el modo actual. */
export function lut(): Uint8ClampedArray {
  const out = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = look.invert ? 1 - i / 255 : i / 255;
    const c: [number, number, number] = look.color === 'gray' ? [t, t, t] : sample(t);
    out[i * 3] = c[0] * 255; out[i * 3 + 1] = c[1] * 255; out[i * 3 + 2] = c[2] * 255;
  }
  return out;
}

/** Puntos RGB (0..1) para registrar un mapa de color en Cornerstone. */
export function rgbPoints(color: 'gray' | 'density', invert: boolean): number[] {
  const pts: number[] = [];
  const N = 24;
  for (let i = 0; i <= N; i++) {
    const x = i / N, t = invert ? 1 - x : x;
    const c: [number, number, number] = color === 'gray' ? [t, t, t] : sample(t);
    pts.push(x, c[0], c[1], c[2]);
  }
  return pts;
}

export const mapName = () => `aba3d-${look.color}${look.invert ? '-inv' : ''}`;
