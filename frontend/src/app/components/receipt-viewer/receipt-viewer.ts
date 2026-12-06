import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  input,
  model,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DecimalPipe } from '@angular/common';
import type { PDFDocumentProxy } from 'pdfjs-dist';

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
const MAX_CANVAS_PIXELS = 16_000_000;
const SCROLL_PADDING = 12;
const ROTATION_STEP = 90;

function normalizeRotation(value: number): number {
  return (((Math.round(value / ROTATION_STEP) * ROTATION_STEP) % 360) + 360) % 360;
}

let pdfjsReady: Promise<typeof import('pdfjs-dist')> | null = null;

function loadPdfjs(): Promise<typeof import('pdfjs-dist')> {
  pdfjsReady ??= import('pdfjs-dist').then((pdfjs) => {
    pdfjs.GlobalWorkerOptions.workerPort = new Worker(new URL('./pdf.worker', import.meta.url), { type: 'module' });
    return pdfjs;
  });
  return pdfjsReady;
}

@Component({
  selector: 'app-receipt-viewer',
  imports: [DecimalPipe],
  templateUrl: './receipt-viewer.html',
  styleUrl: './receipt-viewer.scss',
})
export class ReceiptViewer implements AfterViewInit, OnDestroy {
  readonly src = input.required<string>();
  readonly kind = input.required<'pdf' | 'image'>();
  readonly alt = input('Receipt preview');
  readonly rotation = model(0);

  readonly minZoom = MIN_ZOOM;
  readonly maxZoom = MAX_ZOOM;
  readonly zoom = signal(1);
  readonly pageCount = signal(0);
  readonly isLoading = signal(false);
  readonly error = signal<string | null>(null);

  private readonly imageNatural = signal<{ width: number; height: number } | null>(null);
  private readonly boxSize = signal({ width: 0, height: 0 });
  readonly normalizedRotation = computed(() => normalizeRotation(this.rotation()));
  readonly imageLayout = computed(() => {
    const natural = this.imageNatural();
    const box = this.boxSize();
    if (!natural || !box.width || !box.height) return null;
    const sideways = this.normalizedRotation() % 180 !== 0;
    const width = sideways ? natural.height : natural.width;
    const height = sideways ? natural.width : natural.height;
    const fitWidth = Math.min(box.width, (box.height * width) / height);
    const frameWidth = Math.max(1, Math.floor(fitWidth * this.zoom()));
    const frameHeight = Math.max(1, Math.round((frameWidth * height) / width));
    return { frameWidth, frameHeight, imgWidth: sideways ? frameHeight : frameWidth };
  });

  private readonly scrollRef = viewChild.required<ElementRef<HTMLDivElement>>('scroll');
  private readonly pagesRef = viewChild<ElementRef<HTMLDivElement>>('pages');

  private doc: PDFDocumentProxy | null = null;
  private renderToken = 0;
  private loadToken = 0;
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeObserver?: ResizeObserver;
  private lastWidth = 0;

  constructor() {
    effect(() => {
      const src = this.src();
      const kind = this.kind();
      untracked(() => {
        this.zoom.set(1);
        if (this.rotation() !== 0) this.rotation.set(0);
        this.pageCount.set(0);
        this.error.set(null);
        this.imageNatural.set(null);
        this.loadToken++;
        this.isLoading.set(false);
        void this.closeDocument();
        if (kind === 'pdf') void this.openPdf(src);
      });
    });

    effect(() => {
      this.normalizedRotation();
      untracked(() => {
        if (!this.doc) return;
        if (this.renderTimer) clearTimeout(this.renderTimer);
        this.renderTimer = null;
        void this.renderPages();
      });
    });
  }

  ngAfterViewInit(): void {
    const el = this.scrollRef().nativeElement;
    this.resizeObserver = new ResizeObserver(() => {
      this.boxSize.set({
        width: Math.max(0, el.clientWidth - SCROLL_PADDING * 2),
        height: Math.max(0, el.clientHeight - SCROLL_PADDING * 2),
      });
      if (this.doc && Math.abs(el.clientWidth - this.lastWidth) > 4) this.scheduleRender();
    });
    this.resizeObserver.observe(el);
  }

  onImageLoad(event: Event): void {
    const img = event.target as HTMLImageElement;
    if (img.naturalWidth && img.naturalHeight) {
      this.imageNatural.set({ width: img.naturalWidth, height: img.naturalHeight });
    }
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderToken++;
    this.loadToken++;
    void this.closeDocument();
  }

  zoomIn(): void { this.setZoom(this.zoom() + ZOOM_STEP); }
  zoomOut(): void { this.setZoom(this.zoom() - ZOOM_STEP); }
  resetZoom(): void { this.setZoom(1); }
  rotateLeft(): void { this.rotateBy(-ROTATION_STEP); }
  rotateRight(): void { this.rotateBy(ROTATION_STEP); }

  private rotateBy(delta: number): void {
    this.rotation.set(normalizeRotation(this.normalizedRotation() + delta));
    const el = this.scrollRef().nativeElement;
    el.scrollTop = 0;
    el.scrollLeft = 0;
  }

  onWheel(event: WheelEvent): void {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    this.setZoom(this.zoom() + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
  }

  private setZoom(value: number): void {
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));
    if (next === this.zoom()) return;

    const el = this.scrollRef().nativeElement;
    const ratioX = el.scrollWidth ? (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth : 0.5;
    const ratioY = el.scrollHeight ? (el.scrollTop + el.clientHeight / 2) / el.scrollHeight : 0;

    this.zoom.set(next);
    requestAnimationFrame(() => {
      el.scrollLeft = ratioX * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = ratioY * el.scrollHeight - el.clientHeight / 2;
    });

    if (this.kind() === 'pdf') this.scheduleRender();
  }

  private async openPdf(src: string): Promise<void> {
    this.isLoading.set(true);
    const token = ++this.loadToken;
    this.renderToken++;
    try {
      const pdfjs = await loadPdfjs();
      const doc = await pdfjs.getDocument(src).promise;
      if (token !== this.loadToken) { await doc.destroy(); return; }
      this.doc = doc;
      this.pageCount.set(doc.numPages);
      await this.renderPages();
    } catch {
      if (token === this.loadToken) this.error.set('Unable to display this PDF.');
    } finally {
      if (token === this.loadToken) this.isLoading.set(false);
    }
  }

  private scheduleRender(): void {
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      void this.renderPages();
    }, 200);
  }

  private async renderPages(): Promise<void> {
    const doc = this.doc;
    const container = this.pagesRef()?.nativeElement;
    if (!doc || !container) return;

    const token = ++this.renderToken;
    const scrollEl = this.scrollRef().nativeElement;
    this.lastWidth = scrollEl.clientWidth;
    const dpr = window.devicePixelRatio || 1;
    const targetWidth = Math.max(200, scrollEl.clientWidth - SCROLL_PADDING * 2) * this.zoom() * dpr;

    const canvases: HTMLCanvasElement[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      if (token !== this.renderToken) return;

      const rotation = normalizeRotation(page.rotate + this.normalizedRotation());
      const base = page.getViewport({ scale: 1, rotation });
      let scale = targetWidth / base.width;
      const area = base.width * base.height * scale * scale;
      if (area > MAX_CANVAS_PIXELS) scale *= Math.sqrt(MAX_CANVAS_PIXELS / area);
      const viewport = page.getViewport({ scale, rotation });

      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.className = 'viewer__page';
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      await page.render({ canvasContext: ctx, viewport }).promise;
      if (token !== this.renderToken) return;
      canvases.push(canvas);
    }
    container.replaceChildren(...canvases);
  }

  private async closeDocument(): Promise<void> {
    const doc = this.doc;
    this.doc = null;
    this.pagesRef()?.nativeElement.replaceChildren();
    if (doc) await doc.destroy();
  }
}
