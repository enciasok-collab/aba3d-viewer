# ABA3D Visor CBCT

Visor de tomografía dental (CBCT) de ABA3D para Windows. Abre una carpeta con un estudio DICOM y muestra cortes axial, coronal y sagital, render 3D y mediciones.

## Uso

- **Abrir estudio**: elige la carpeta del estudio o arrástrala sobre la ventana.
- **Rueda del mouse**: recorre los cortes. **Botón derecho**: zoom. **Rueda presionada**: mover.
- **Doble clic** en una vista: ampliarla o restaurarla.
- Atajos: `W` contraste, `C` cruz, `M` mover, `Z` zoom, `D` distancia, `L` distancia continua (doble clic termina), `G` rotar corte, `A` ángulo, `V` densidad, `R` restablecer.

### Archivo de exámenes (C:\DATA)

Con el programa instalado (en `C:\Program Files\ABA3D Viewer`), cada examen que se abre desde una carpeta o ZIP se copia en `C:\DATA\<fecha>_<paciente>_<código>` junto con sus medidas. Al abrir el programa sin examen aparece el listado de exámenes guardados.

Si se abre un examen que ya está en el archivo, el programa pregunta si abrir el guardado (con sus medidas) o ver el nuevo como **temporal**: en el temporal las medidas no se guardan.

Al desinstalar se pregunta si borrar solo el programa o también los exámenes de `C:\DATA`.

### Modo disco (pendrive / DVD)

Si `ABA3D-Viewer-portable.exe` se copia a un pendrive o DVD junto a un archivo `.zip` con el examen, o a una carpeta `DICOM` (o `IMAGES` / `Estudio`), al abrirlo carga el estudio solo, sin instalar nada. En este modo no se escribe nada en el equipo.

```
PENDRIVE/
├─ ABA3D-Viewer-portable.exe
└─ DICOM/
   └─ ... archivos del estudio
```

Requiere WebView2, que viene con Windows 10 y 11. El instalador lo agrega si falta.

### Herramientas añadidas en 0.6–0.7

- **Continua** (`L`): distancia angulada por tramos; doble clic o Enter termina.
- **Rotar** (`G`): gira la imagen del corte para dejar vertical el eje del diente.
- **Menos metal**: atenúa estrías y halo alrededor de implantes, coronas, endodoncias y tornillos (ayuda de lectura; no mide hueso pegado al metal con el filtro activo).
- **Vía aérea**: segmentación automática con volumen de fosas nasales, nasofaringe, orofaringe, senos maxilares, celdillas etmoidales, frontales y esfenoidal. `*` = valor parcial (la cavidad sale cortada en el examen). Valores aproximados: revisar los colores sobre los cortes.

## Desarrollo

```bash
npm install
npm run dev          # visor en el navegador: http://localhost:5173
npx tauri dev        # app de escritorio (requiere Rust)
npx tauri build      # instalador NSIS
```

Cada `push` a `main` compila el instalador en GitHub Actions (pestaña **Actions → artefacto ABA3D-Viewer-Windows**). Con una etiqueta `v0.1.0` se publica además como *Release*.

## Tecnología

- [Cornerstone3D](https://github.com/cornerstonejs/cornerstone3D) (MIT): lectura DICOM, MPR y render 3D.
- [Tauri 2](https://tauri.app) (MIT/Apache-2.0): aplicación de escritorio e instalador.
