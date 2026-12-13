// Reduce un volumen promediando bloques f×f×f. Se usa solo para que la tarjeta gráfica pueda dibujar
// estudios muy grandes; la panorámica sigue usando el volumen completo.
export function decimateData(data: any, dims: number[], f: number) {
  const [nx, ny, nz] = dims;
  const ox = Math.floor(nx / f), oy = Math.floor(ny / f), oz = Math.floor(nz / f);
  const out = new (data.constructor as any)(ox * oy * oz);
  const div = f * f * f;
  for (let k = 0; k < oz; k++) for (let j = 0; j < oy; j++) {
    for (let i = 0; i < ox; i++) {
      let s = 0;
      for (let c = 0; c < f; c++) {
        const zc = (k * f + c) * nx * ny;
        for (let b = 0; b < f; b++) {
          const base = zc + (j * f + b) * nx + i * f;
          for (let a = 0; a < f; a++) s += data[base + a];
        }
      }
      out[i + j * ox + k * ox * oy] = Math.round(s / div);
    }
  }
  return { data: out, dims: [ox, oy, oz] as [number, number, number] };
}
