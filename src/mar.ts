/**
 * Reducción de artefacto metálico (sobre el volumen ya reconstruido).
 * En cada corte axial se detecta el metal (implantes, coronas, endodoncias, tornillos) y en una franja
 * alrededor se reemplaza cada vóxel de baja densidad por la mediana de sus vecinos que no son metal.
 * Lo denso (cortical, esmalte, roscas del implante con efecto de volumen parcial) no se toca. Así se atenúan las
 * estrías finas y el "halo" que rodea al metal. El metal se conserva tal cual.
 * No recupera información perdida: es una ayuda de lectura, no una corrección de la reconstrucción.
 */
export interface MarResult { data: any; metalVoxels: number; threshold: number; }

export async function reduceMetal(
  src: ArrayLike<number> & { length: number; constructor: any },
  dims: number[], spacing: number[], threshold: number, dense: number,
  onProgress: (f: number) => void,
): Promise<MarResult> {
  const [nx, ny, nz] = dims;
  const n2 = nx * ny;
  const out = new (src.constructor as any)(src.length);
  out.set(src as any);
  const R = Math.max(5, Math.min(30, Math.round(6 / (spacing[0] || 0.3)))); // ≈6 mm alrededor del metal
  const H = 2; // vecindario 5×5 para la mediana
  const metal = new Uint8Array(n2);
  const dist = new Float32Array(n2);
  const buf = new Float64Array((2 * H + 1) ** 2);
  let metalVoxels = 0;
  let last = performance.now();

  for (let z = 0; z < nz; z++) {
    const off = z * n2;
    let any = 0;
    for (let i = 0; i < n2; i++) { const m = src[off + i] >= threshold ? 1 : 0; metal[i] = m; any += m; }
    metalVoxels += any;
    if (any) {
      // distancia al metal (chamfer 3-4, en vóxeles ×3) para una franja circular con borde suave
      const INF = 1e9;
      for (let i = 0; i < n2; i++) dist[i] = metal[i] ? 0 : INF;
      for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
        const i = y * nx + x; let d = dist[i];
        if (x > 0) d = Math.min(d, dist[i - 1] + 3);
        if (y > 0) { d = Math.min(d, dist[i - nx] + 3); if (x > 0) d = Math.min(d, dist[i - nx - 1] + 4); if (x < nx - 1) d = Math.min(d, dist[i - nx + 1] + 4); }
        dist[i] = d;
      }
      for (let y = ny - 1; y >= 0; y--) for (let x = nx - 1; x >= 0; x--) {
        const i = y * nx + x; let d = dist[i];
        if (x < nx - 1) d = Math.min(d, dist[i + 1] + 3);
        if (y < ny - 1) { d = Math.min(d, dist[i + nx] + 3); if (x < nx - 1) d = Math.min(d, dist[i + nx + 1] + 4); if (x > 0) d = Math.min(d, dist[i + nx - 1] + 4); }
        dist[i] = d;
      }
      // mediana de los vecinos que no son metal
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const i = y * nx + x;
          const dd = dist[i] / 3;
          if (metal[i] || dd > R) continue;
          if (src[off + i] >= dense) continue; // hueso cortical, esmalte y bordes del propio metal: intactos
          const w = dd <= R * 0.6 ? 1 : 1 - (dd - R * 0.6) / (R * 0.4);
          let k = 0;
          for (let dy = -H; dy <= H; dy++) {
            const yy = y + dy; if (yy < 0 || yy >= ny) continue;
            for (let dx = -H; dx <= H; dx++) {
              const xx = x + dx; if (xx < 0 || xx >= nx) continue;
              const j = yy * nx + xx;
              if (!metal[j]) buf[k++] = src[off + j];
            }
          }
          if (k < 3) continue;
          const s = buf.subarray(0, k).sort();
          out[off + i] = Math.round(w * s[k >> 1] + (1 - w) * src[off + i]);
        }
      }
    }
    if (performance.now() - last > 40) { onProgress((z + 1) / nz); await new Promise((r) => setTimeout(r, 0)); last = performance.now(); }
  }
  onProgress(1);
  return { data: out, metalVoxels, threshold };
}

/** Umbral de metal: el metal satura cerca del máximo del estudio; el esmalte queda bastante más abajo. */
/** Desde aquí no se modifica nada: hueso cortical, esmalte y el borde del metal. */
export function denseThreshold(min: number, max: number) { return min + 0.55 * (max - min); }

export function metalThreshold(min: number, max: number, hu: boolean) {
  const rel = min + 0.8 * (max - min);
  return hu ? Math.max(2500, rel) : rel;
}
