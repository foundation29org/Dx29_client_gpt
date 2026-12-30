import { AfterViewInit, ChangeDetectorRef, Component, ElementRef, Inject, NgZone, OnDestroy, PLATFORM_ID, ViewChild, ChangeDetectionStrategy } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { REPORTS_DATA } from './reports-data';
import { ReportsData, ReportsTopItem } from './reports-data.model';

interface ChartPoint {
  x: number;
  y: number;
  value: string;
  label: string;
  questions: boolean;
}

interface Tick {
  pos: number;
  label: string;
}

interface Bar {
  label: string;
  value: string;
  pct: number;
  /** Solo en la lista de países: para resaltarlo en el mapa. */
  code?: string;
}

/** Ancho máximo de la barra más larga, para dejar sitio al valor en su extremo. */
const BAR_MAX_PCT = 80;

// El proyecto compila con lib es2016, que no conoce estas opciones de Intl (sí los navegadores y Node).
type NumberOptions = Intl.NumberFormatOptions & { notation?: 'compact' | 'standard' };
type DateOptions = Intl.DateTimeFormatOptions & { dateStyle?: 'long' | 'medium' | 'short' };

@Component({
    selector: 'app-reports-page',
    templateUrl: './reports-page.component.html',
    styleUrls: ['./reports-page.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class ReportsPageComponent implements AfterViewInit, OnDestroy {
  readonly data: ReportsData = REPORTS_DATA;
  readonly margin = { top: 28, right: 24, bottom: 32, left: 52 };
  readonly height = 300;

  @ViewChild('chartBox') chartBox?: ElementRef<HTMLElement>;

  locale = 'en';
  width = 760;

  // Cifras formateadas en el idioma de la interfaz
  heroValue = '';
  heroExact = '';
  firstMonthLong = '';
  lastMonthLong = '';
  lastMonthDiagnoses = '';
  rating = '';
  positiveVotes = '';
  votes = '';
  updated = '';
  topFrom = '';
  topTo = '';
  countriesCount = '';
  countriesFrom = '';
  countriesTo = '';

  // Gráfico de diagnósticos por mes
  points: ChartPoint[] = [];
  linePath = '';
  areaPath = '';
  yTicks: Tick[] = [];
  xTicks: Tick[] = [];
  peakIndex = 0;
  hover: number | null = null;
  chartLabelParams: Record<string, string> = {};
  tableRows: { month: string; value: string; questions: boolean }[] = [];

  diseaseBars: Bar[] = [];
  symptomBars: Bar[] = [];
  countryBars: Bar[] = [];

  // Mapa de países
  levelsFrom = '';
  hasMap = false;
  mapHighlight: string | null = null;

  private readonly isBrowser: boolean;
  private resizeObserver?: ResizeObserver;
  private langSub?: Subscription;

  constructor(
    private translate: TranslateService,
    private cdr: ChangeDetectorRef,
    private zone: NgZone,
    @Inject(PLATFORM_ID) platformId: object
  ) {
    this.isBrowser = isPlatformBrowser(platformId);
    this.setLocale(this.translate.currentLang || this.translate.getDefaultLang() || 'en');
    this.langSub = this.translate.onLangChange.subscribe(event => {
      this.setLocale(event.lang);
      this.cdr.markForCheck();
    });
  }

  ngAfterViewInit(): void {
    if (!this.isBrowser || !this.chartBox || typeof ResizeObserver === 'undefined') {
      return;
    }
    this.resizeObserver = new ResizeObserver(entries => {
      const width = Math.round(entries[0].contentRect.width);
      if (width > 0 && width !== this.width) {
        this.zone.run(() => {
          this.width = width;
          this.buildChart();
          this.cdr.detectChanges();
        });
      }
    });
    this.resizeObserver.observe(this.chartBox.nativeElement);
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    this.langSub?.unsubscribe();
  }

  get plotWidth(): number {
    return Math.max(this.width - this.margin.left - this.margin.right, 10);
  }

  get plotHeight(): number {
    return this.height - this.margin.top - this.margin.bottom;
  }

  get lastIndex(): number {
    return this.points.length - 1;
  }

  /** El tooltip se abre hacia el lado con más sitio. */
  get tooltipOnLeft(): boolean {
    return this.hover !== null && this.points[this.hover].x > this.width / 2;
  }

  onPointerMove(event: PointerEvent): void {
    const svg = event.currentTarget as SVGElement;
    const rect = svg.getBoundingClientRect();
    const scale = rect.width > 0 ? this.width / rect.width : 1;
    const x = (event.clientX - rect.left) * scale;
    this.hover = this.nearestIndex(x);
  }

  onChartKey(event: KeyboardEvent): void {
    const last = this.lastIndex;
    const current = this.hover ?? last;
    const next: Record<string, number> = {
      ArrowLeft: Math.max(current - 1, 0),
      ArrowRight: Math.min(current + 1, last),
      Home: 0,
      End: last
    };
    if (event.key in next) {
      event.preventDefault();
      this.hover = next[event.key];
    } else if (event.key === 'Escape') {
      this.hover = null;
    }
  }

  private nearestIndex(x: number): number {
    const n = this.points.length;
    if (n < 2) {
      return 0;
    }
    const step = this.plotWidth / (n - 1);
    const i = Math.round((x - this.margin.left) / step);
    return Math.min(Math.max(i, 0), n - 1);
  }

  private setLocale(lang: string): void {
    this.locale = lang || 'en';
    const d = this.data;
    const int = this.numberFormat({});
    const compact = this.numberFormat({ notation: 'compact', maximumFractionDigits: 2 });
    const compact1 = this.numberFormat({ notation: 'compact', maximumFractionDigits: 1 });

    this.heroValue = compact.format(d.totals.diagnoses);
    this.heroExact = int.format(d.totals.diagnoses);
    this.firstMonthLong = this.month(d.firstMonth, 'long');
    this.lastMonthLong = this.month(d.lastMonth, 'long');
    this.lastMonthDiagnoses = int.format(d.totals.lastMonthDiagnoses);
    const fb = d.feedback;
    this.rating = fb?.rating ? this.numberFormat({ minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(fb.rating) : '';
    this.positiveVotes = fb?.positivePct ? this.numberFormat({ style: 'percent', maximumFractionDigits: 1 }).format(fb.positivePct / 100) : '';
    this.votes = fb?.votes ? compact1.format(fb.votes) : '';
    this.updated = this.dateFormat({ dateStyle: 'long' }).format(new Date(d.generatedAt + 'T12:00:00Z'));
    this.topFrom = this.month(d.topPeriod.from, 'long');
    this.topTo = this.month(d.topPeriod.to, 'long');
    this.countriesCount = d.countries ? int.format(d.countries.count) : '';
    this.countriesFrom = d.countries ? this.month(d.countries.from, 'long') : '';
    this.countriesTo = d.countries ? this.month(d.countries.to, 'long') : '';

    this.diseaseBars = this.bars(d.topDiseases, int);
    this.symptomBars = this.bars(d.topSymptoms, int);
    const pct = this.numberFormat({ style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const items = d.countries?.items ?? [];
    const maxShare = Math.max(...items.map(c => c.share), 0.0001);
    this.countryBars = items.map(c => ({
      label: this.countryName(c.code),
      value: pct.format(c.share),
      pct: (c.share / maxShare) * BAR_MAX_PCT,
      code: c.code
    }));
    // Mapa: solo colores por país, sin cifras
    this.hasMap = Object.keys(d.countries?.levels ?? {}).length > 0;
    this.levelsFrom = d.countries?.levelsFrom ? this.month(d.countries.levelsFrom, 'long') : '';

    this.tableRows = [...d.monthly].reverse().map(row => ({
      month: this.month(row.m, 'long'),
      value: int.format(row.d),
      questions: !!row.q
    }));
    this.buildChart();
  }

  private buildChart(): void {
    const monthly = this.data.monthly;
    const n = monthly.length;
    if (!n) {
      return;
    }
    const { left, top } = this.margin;
    const max = Math.max(...monthly.map(r => r.d));
    const step = this.niceStep(max);
    const yMax = Math.ceil(max / step) * step;
    const base = top + this.plotHeight;
    const xAt = (i: number) => left + (n > 1 ? (i * this.plotWidth) / (n - 1) : this.plotWidth / 2);
    const yAt = (v: number) => base - (v / yMax) * this.plotHeight;
    const int = this.numberFormat({});
    const compact = this.numberFormat({ notation: 'compact', maximumFractionDigits: 1 });

    this.points = monthly.map((row, i) => ({
      x: xAt(i),
      y: yAt(row.d),
      value: int.format(row.d),
      label: this.month(row.m, 'long'),
      questions: !!row.q
    }));
    this.linePath = this.points.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join('');
    this.areaPath = `${this.linePath}L${xAt(n - 1).toFixed(1)},${base}L${xAt(0).toFixed(1)},${base}Z`;

    this.yTicks = [];
    for (let v = 0; v <= yMax; v += step) {
      this.yTicks.push({ pos: yAt(v), label: compact.format(v) });
    }
    this.xTicks = monthly
      .map((row, i) => ({ row, i }))
      .filter(({ row }) => row.m.endsWith('-01'))
      .map(({ row, i }) => ({ pos: xAt(i), label: row.m.slice(0, 4) }));

    this.peakIndex = monthly.reduce((best, row, i) => (row.d > monthly[best].d ? i : best), 0);
    const peak = monthly[this.peakIndex];
    const last = monthly[n - 1];
    this.chartLabelParams = {
      from: this.month(monthly[0].m, 'long'),
      to: this.month(last.m, 'long'),
      peak: int.format(peak.d),
      peakMonth: this.month(peak.m, 'long'),
      last: int.format(last.d),
      lastMonth: this.month(last.m, 'long')
    };
  }

  /** Paso «redondo» del eje Y (1, 2, 2,5 o 5 × 10^n) para unas 4 divisiones. */
  private niceStep(max: number): number {
    const raw = Math.max(max, 1) / 4;
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / pow;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow;
  }

  private bars(items: ReportsTopItem[], format: Intl.NumberFormat): Bar[] {
    const max = Math.max(...items.map(i => i.count), 1);
    return items.map(i => ({ label: i.name, value: format.format(i.count), pct: (i.count / max) * BAR_MAX_PCT }));
  }

  private month(ym: string, style: 'long' | 'short'): string {
    const [y, m] = ym.split('-').map(Number);
    return this.dateFormat({ month: style, year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, 1)));
  }

  private countryName(code: string): string {
    const DisplayNames = (Intl as any).DisplayNames;
    if (!DisplayNames) {
      return code;
    }
    try {
      return new DisplayNames([this.locale, 'en'], { type: 'region' }).of(code) || code;
    } catch {
      return code;
    }
  }

  private numberFormat(options: NumberOptions): Intl.NumberFormat {
    try {
      return new Intl.NumberFormat(this.locale, options);
    } catch {
      return new Intl.NumberFormat('en', options);
    }
  }

  private dateFormat(options: DateOptions): Intl.DateTimeFormat {
    try {
      return new Intl.DateTimeFormat(this.locale, options);
    } catch {
      return new Intl.DateTimeFormat('en', options);
    }
  }
}
