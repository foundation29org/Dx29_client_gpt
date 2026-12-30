import { Component, Inject, Input, OnChanges, OnInit, PLATFORM_ID, SimpleChanges, ChangeDetectionStrategy } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import type { WorldMap } from './world-map';

interface MapShape {
  c: string;
  d: string;
  level: number;
}

interface MapDot {
  c: string;
  x: number;
  y: number;
  level: number;
}

interface MapTip {
  name: string;
  level: number;
  x: number;
  y: number;
  left: boolean;
  above: boolean;
}

/**
 * Mapa del mundo de /reports: cada país con el tono de su nivel de uso (reports-data.ts, `countries.levels`).
 * Las fronteras (world-map.ts, ~80 KB) se cargan aparte y solo en el navegador; el HTML prerenderizado
 * reserva el hueco y la tabla de la página lleva los mismos datos.
 */
@Component({
  selector: 'app-reports-world-map',
  templateUrl: './reports-world-map.component.html',
  styleUrls: ['./reports-world-map.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  standalone: false
})
export class ReportsWorldMapComponent implements OnInit, OnChanges {
  /** Nivel por país (ISO alfa-2), de 1 a 5. */
  @Input() levels: Record<string, number> = {};
  @Input() locale = 'en';
  @Input() label = '';
  /** País resaltado desde fuera (al pasar por la lista de países). */
  @Input() highlight: string | null = null;

  readonly steps = [1, 2, 3, 4, 5];
  map: WorldMap | null = null;
  shapes: MapShape[] = [];
  dots: MapDot[] = [];
  hoverCode: string | null = null;
  tip: MapTip | null = null;

  private readonly isBrowser: boolean;
  private readonly names = new Map<string, string>();

  constructor(@Inject(PLATFORM_ID) platformId: object) {
    this.isBrowser = isPlatformBrowser(platformId);
  }

  ngOnInit(): void {
    if (!this.isBrowser) {
      return;
    }
    import('./world-map')
      .then(m => {
        this.map = m.WORLD_MAP;
        this.build();
      })
      .catch(() => (this.map = null));
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['locale']) {
      this.names.clear();
      this.tip = null;
    }
    if (changes['levels']) {
      this.build();
    }
  }

  get activeCode(): string | null {
    return this.hoverCode ?? this.highlight;
  }

  get activeShapes(): MapShape[] {
    const code = this.activeCode;
    return code ? this.shapes.filter(s => s.c === code) : [];
  }

  get activeDots(): MapDot[] {
    const code = this.activeCode;
    return code ? this.dots.filter(d => d.c === code) : [];
  }

  onPointer(event: PointerEvent, frame: HTMLElement): void {
    const code = (event.target as Element | null)?.getAttribute?.('data-c');
    if (!code) {
      this.clear();
      return;
    }
    const rect = frame.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    this.hoverCode = code;
    this.tip = {
      name: this.countryName(code),
      level: this.levels[code] ?? 0,
      x,
      y,
      left: x > rect.width / 2,
      above: y > rect.height / 2
    };
  }

  onLeave(event: PointerEvent): void {
    // En pantallas táctiles el tooltip se queda hasta tocar otro sitio
    if (event.pointerType !== 'touch') {
      this.clear();
    }
  }

  clear(): void {
    this.hoverCode = null;
    this.tip = null;
  }

  private build(): void {
    if (!this.map) {
      return;
    }
    const level = (c: string) => this.levels?.[c] ?? 0;
    this.shapes = this.map.shapes.map(s => ({ c: s.c, d: s.d, level: level(s.c) }));
    this.dots = this.map.dots.map(d => ({ c: d.c, x: d.x, y: d.y, level: level(d.c) }));
  }

  private countryName(code: string): string {
    const cached = this.names.get(code);
    if (cached) {
      return cached;
    }
    let name: string = code;
    const DisplayNames = (Intl as any).DisplayNames;
    if (DisplayNames) {
      try {
        name = new DisplayNames([this.locale, 'en'], { type: 'region' }).of(code) || code;
      } catch {
        name = code;
      }
    }
    this.names.set(code, name);
    return name;
  }
}
