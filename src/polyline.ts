/**
 * Distancia continua (polilínea): cada clic fija un vértice y la línea "gira" desde ahí;
 * doble clic termina. Mide la suma de los tramos en mm.
 * Se construye sobre AngleTool de Cornerstone para reutilizar arrastre, memo y selección.
 */
import { getEnabledElement, triggerEvent, eventTarget } from '@cornerstonejs/core';
import * as csTools from '@cornerstonejs/tools';

const T: any = csTools;
const { Events, ChangeTypes } = T.Enums;
const { addAnnotation, getAnnotations, removeAnnotation } = T.annotation.state;
const { drawPolyline, drawHandles } = T.drawing;
const { triggerAnnotationRenderForViewportIds } = T.utilities;
const { getViewportIdsWithToolToRender } = T.utilities.viewportFilters;
const { hideElementCursor, resetElementCursor } = T.cursors.elementCursor;
const store = T.state;

const dist3 = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
function segDist(p: number[], a: number[], b: number[]) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}
function polyLength(pts: number[][]) {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += dist3(pts[i - 1], pts[i]);
  return s;
}
function fire(type: string, detail: any) { triggerEvent(eventTarget, type, detail); }

export class PolylineTool extends (T.AngleTool as any) {
  static toolName = 'Polyline';
  drawing = false;
  drawElement: HTMLElement | null = null;

  constructor(toolProps: any = {}) {
    super(toolProps);
    const self: any = this;

    self.addNewAnnotation = (evt: any) => {
      if (this.drawing) return;
      const { currentPoints, element } = evt.detail;
      const w = currentPoints.world;
      hideElementCursor(element);
      self.isDrawing = true;
      this.drawing = true;
      this.drawElement = element;
      const annotation = self.createAnnotation(evt, [[...w], [...w]]);
      addAnnotation(annotation, element);
      const viewportIdsToRender = getViewportIdsWithToolToRender(element, self.getToolName());
      self.editData = { annotation, viewportIdsToRender, handleIndex: 1, movingTextBox: false, newAnnotation: true, hasMoved: false };
      self._activateDraw(element);
      element.addEventListener(Events.MOUSE_DOUBLE_CLICK, self._dblCallback);
      evt.preventDefault();
      triggerAnnotationRenderForViewportIds(viewportIdsToRender);
      return annotation;
    };

    // Clic (o soltar tras arrastrar): fija el vértice actual y abre un tramo nuevo
    self._endCallback = (evt: any) => {
      const { element } = evt.detail;
      const ed = self.editData;
      if (!ed) return;
      if (this.drawing) {
        const pts: number[][] = ed.annotation.data.handles.points;
        if (!ed.hasMoved) return; // primer clic sin mover todavía
        const last = pts[pts.length - 1];
        // evita vértices duplicados por clics repetidos en el mismo lugar
        if (dist3(last, pts[pts.length - 2]) < 1e-3) return;
        pts.push([...last]);
        ed.handleIndex = pts.length - 1;
        ed.hasMoved = false;
        ed.annotation.invalidated = true;
        triggerAnnotationRenderForViewportIds(ed.viewportIdsToRender);
        return;
      }
      // fin de una edición (mover vértice o la línea completa)
      ed.annotation.data.handles.activeHandleIndex = null;
      self._deactivateModify(element);
      resetElementCursor(element);
      triggerAnnotationRenderForViewportIds(ed.viewportIdsToRender);
      self.doneEditMemo();
      self.editData = null;
      self.isDrawing = false;
    };

    // Doble clic: termina la medida
    self._dblCallback = (evt: any) => {
      evt.preventDefault?.();
      this.finish();
    };

    self.cancel = (element: HTMLElement) => {
      if (!this.drawing) return;
      const uid = self.editData?.annotation?.annotationUID;
      this.finish(element);
      return uid;
    };

    self.isPointNearTool = (element: HTMLElement, annotation: any, canvas: number[], proximity: number) => {
      const { viewport } = getEnabledElement(element) as any;
      const c = annotation.data.handles.points.map((p: number[]) => viewport.worldToCanvas(p));
      for (let i = 1; i < c.length; i++) if (segDist(canvas, c[i - 1], c[i]) <= proximity) return true;
      return false;
    };

    self.renderAnnotation = (enabledElement: any, svg: any) => {
      let rendered = false;
      const { viewport } = enabledElement;
      const { element } = viewport;
      let list = getAnnotations(self.getToolName(), element);
      if (!list?.length) return false;
      list = self.filterInteractableAnnotationsForElement(element, list);
      if (!list?.length) return false;
      const targetId = self.getTargetId(viewport);
      for (const annotation of list) {
        const { annotationUID, data } = annotation;
        const { points, activeHandleIndex } = data.handles;
        const styleSpecifier = { toolGroupId: self.toolGroupId, toolName: self.getToolName(), viewportId: viewport.id, annotationUID };
        const { color, lineWidth, lineDash } = self.getAnnotationStyle({ annotation, styleSpecifier });
        const canvas = points.map((p: number[]) => viewport.worldToCanvas(p));
        const length = polyLength(points);
        data.cachedStats[targetId] = { length, unit: 'mm', segments: points.length - 1 };
        if (annotation.invalidated) {
          annotation.invalidated = false;
          fire(Events.ANNOTATION_MODIFIED, { annotation, viewportId: viewport.id, renderingEngineId: viewport.getRenderingEngine()?.id, changeType: ChangeTypes.StatsUpdated });
        }
        const drawingThis = this.drawing && self.editData?.annotation === annotation;
        if (drawingThis || (activeHandleIndex !== null && activeHandleIndex !== undefined && !self.editData)) {
          const hp = drawingThis ? canvas.slice(0, -1) : [canvas[activeHandleIndex]];
          if (hp.length) drawHandles(svg, annotationUID, '0', hp, { color, lineDash, lineWidth });
        }
        drawPolyline(svg, annotationUID, '1', canvas, { color, width: lineWidth, lineDash });
        rendered = true;
        if (length < 1e-3) continue;
        const txt = `${length.toFixed(1)} mm` + (points.length > 2 ? ` (${points.length - 1} tramos)` : '');
        self.renderLinkedTextBoxAnnotation({
          enabledElement, svgDrawingHelper: svg, annotation, styleSpecifier,
          textLines: [txt], canvasCoordinates: canvas, placementPoints: [canvas[canvas.length - 1], canvas[canvas.length - 1]],
        });
      }
      return rendered;
    };

    self._calculateCachedStats = (annotation: any) => annotation.data.cachedStats;
    self._throttledCalculateCachedStats = self._calculateCachedStats;
  }

  /** ¿Hay una medida continua a medio trazar? */
  isBusy() { return this.drawing; }

  /** Cierra la medida en curso (doble clic, cambio de herramienta o Enter). */
  finish(el?: HTMLElement) {
    const self: any = this;
    if (!this.drawing) return;
    const element = el || this.drawElement!;
    const ed = self.editData;
    this.drawing = false;
    this.drawElement = null;
    self._deactivateDraw(element);
    element.removeEventListener(Events.MOUSE_DOUBLE_CLICK, self._dblCallback);
    store.isInteractingWithTool = false;
    resetElementCursor(element);
    self.isDrawing = false;
    self.editData = null;
    if (!ed) return;
    const { annotation, viewportIdsToRender } = ed;
    const pts: number[][] = annotation.data.handles.points;
    // el último vértice flotante se queda donde se hizo el doble clic; se quitan duplicados finales
    while (pts.length > 2 && dist3(pts[pts.length - 1], pts[pts.length - 2]) < 1e-3) pts.pop();
    annotation.data.handles.activeHandleIndex = null;
    annotation.highlighted = false;
    if (pts.length < 2 || polyLength(pts) < 0.05) {
      removeAnnotation(annotation.annotationUID);
      triggerAnnotationRenderForViewportIds(viewportIdsToRender);
      return;
    }
    annotation.invalidated = true;
    triggerAnnotationRenderForViewportIds(viewportIdsToRender);
    self.doneEditMemo?.();
    // los datos se actualizan en el próximo render; se avisa con el largo ya calculado
    const L = polyLength(pts);
    Object.keys(annotation.data.cachedStats || {}).forEach((k) => { annotation.data.cachedStats[k] = { length: L, unit: 'mm', segments: pts.length - 1 }; });
    if (!Object.keys(annotation.data.cachedStats || {}).length) annotation.data.cachedStats = { poly: { length: L, unit: 'mm', segments: pts.length - 1 } };
    fire(Events.ANNOTATION_COMPLETED, { annotation });
  }
}
