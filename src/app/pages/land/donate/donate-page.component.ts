import { Component, ElementRef, Inject, OnDestroy, OnInit, PLATFORM_ID, ViewChild, ChangeDetectionStrategy } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { BrandingService } from 'app/shared/services/branding.service';
import { AnalyticsService } from 'app/shared/services/analytics.service';
import { REPORTS_DATA } from '../reports/reports-data';

/** Campaña de Donorbox que recoge las donaciones hechas desde DxGPT. */
const DONORBOX_CAMPAIGN = 'dxgpt';
const DONORBOX_WIDGET_SRC = 'https://donorbox.org/widget.js';
/** Idiomas en los que Donorbox enseña su formulario; el resto lo ve en inglés. */
const DONORBOX_LANGUAGES = ['da', 'de', 'en', 'es', 'fr', 'it', 'nl', 'pt', 'br', 'sv', 'ja', 'zh', 'tw'];

/** Desde dónde se llega a la página (parámetro ?from=). Lo que no esté aquí cuenta como «direct». */
const KNOWN_SOURCES = ['menu', 'results', 'export', 'permalink', 'footer', 'collaboration', 'rating', 'download', 'share', 'copy'];

/** Zonas horarias de España: solo ahí sale marcada la deducción fiscal española. */
const SPAIN_TIME_ZONES = ['Europe/Madrid', 'Atlantic/Canary', 'Africa/Ceuta'];

/** IRPF (Ley 49/2002): 80 % de los primeros 250 € donados en el año y 40 % del resto. */
const TAX_FIRST_TRANCHE = 250;
const TAX_FIRST_RATE = 0.8;
const TAX_REST_RATE = 0.4;

export type DonatePeriod = 'once' | 'monthly';

const AMOUNTS: Record<DonatePeriod, number[]> = { once: [10, 25, 50], monthly: [5, 10, 25] };
const DEFAULT_AMOUNT: Record<DonatePeriod, number> = { once: 25, monthly: 10 };
const MAX_AMOUNT = 100000;
/** Estimación: cada consulta cuesta unos 10 céntimos. */
const QUERIES_PER_EURO = 10;

const SUPPORT_EMAIL = 'support@foundation29.org';

@Component({
    selector: 'app-donate-page',
    templateUrl: './donate-page.component.html',
    styleUrls: ['./donate-page.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class DonatePageComponent implements OnInit, OnDestroy {
  @ViewChild('donateBox') donateBox?: ElementRef<HTMLElement>;

  readonly periods: DonatePeriod[] = ['once', 'monthly'];
  /** El correo va como enlace dentro de la frase traducida. */
  readonly supportEmailLink = `<a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>`;
  readonly finalAmount = DEFAULT_AMOUNT.once;
  readonly finalQueries = DEFAULT_AMOUNT.once * QUERIES_PER_EURO;

  isBrowser = false;
  /** Paso 1: elegir importe. Paso 2: formulario de Donorbox con ese importe. */
  step: 1 | 2 = 1;
  period: DonatePeriod = 'monthly';
  presetAmount = DEFAULT_AMOUNT.monthly;
  customAmount = '';
  /** La zona horaria del navegador es de España. Fuera, la casilla de la deducción no se muestra. */
  inSpain = false;
  paysTaxInSpain = false;
  showTaxDetails = false;
  donorboxEmbedUrl: SafeResourceUrl | null = null;
  donorboxPageUrl = `https://donorbox.org/${DONORBOX_CAMPAIGN}`;

  private source = 'direct';
  private subscription = new Subscription();
  private formatters = new Map<string, Intl.NumberFormat>();
  private brandSplits = new Map<string, { before: string; after: string } | null>();

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private translate: TranslateService,
    private sanitizer: DomSanitizer,
    private brandingService: BrandingService,
    private analyticsService: AnalyticsService,
    @Inject(PLATFORM_ID) private platformId: Object
  ) {
    this.isBrowser = isPlatformBrowser(this.platformId);
  }

  ngOnInit(): void {
    // Los tenants sin donación (p. ej. SaludGPT) no tienen esta página.
    this.subscription.add(
      this.brandingService.brandingConfig$.subscribe(config => {
        if (config && config.links.donate === null) {
          this.router.navigate(['/']);
        }
      })
    );

    if (!this.isBrowser) return;

    const from = this.route.snapshot.queryParamMap.get('from') || '';
    this.source = KNOWN_SOURCES.includes(from) ? from : 'direct';
    this.inSpain = this.isInSpain();
    this.paysTaxInSpain = this.inSpain;
    // event_label es lo único que llega a GA4: lleva el origen para poder desglosarlo allí
    this.analyticsService.trackEvent('Donate page - view', { from: this.source, event_label: this.source });
  }

  ngOnDestroy(): void {
    this.subscription.unsubscribe();
  }

  get amounts(): number[] {
    return AMOUNTS[this.period];
  }

  get isMonthly(): boolean {
    return this.period === 'monthly';
  }

  get hasCustomAmount(): boolean {
    return this.customAmount !== '';
  }

  /** Importe elegido: el escrito a mano manda sobre los botones. */
  get amount(): number {
    return this.hasCustomAmount ? parseInt(this.customAmount, 10) : this.presetAmount;
  }

  /** Total donado en un año con el importe y la frecuencia elegidos. */
  get yearly(): number {
    return this.isMonthly ? this.amount * 12 : this.amount;
  }

  get deduction(): number {
    const first = Math.min(this.yearly, TAX_FIRST_TRANCHE);
    const rest = Math.max(this.yearly - TAX_FIRST_TRANCHE, 0);
    return Math.round(first * TAX_FIRST_RATE + rest * TAX_REST_RATE);
  }

  get realCost(): number {
    return this.yearly - this.deduction;
  }

  get realCostPerMonth(): number {
    return Math.round(this.realCost / 12);
  }

  get queriesPaid(): number {
    return this.yearly * QUERIES_PER_EURO;
  }

  // Cifras de uso: las mismas que publica /reports, se actualizan cada mes.
  get totalQueries(): string {
    return this.formatter('compact', { notation: 'compact', maximumFractionDigits: 2 } as Intl.NumberFormatOptions)
      .format(REPORTS_DATA.totals.diagnoses);
  }

  get countries(): string {
    return REPORTS_DATA.countries ? this.formatNumber(REPORTS_DATA.countries.count) : '';
  }

  get lastMonthQueries(): string {
    return this.formatNumber(REPORTS_DATA.totals.lastMonthDiagnoses);
  }

  /** «Más de 60.000 consultas al mes»: el último mes, redondeado hacia abajo a decenas de millar. */
  get monthlyQueriesFloor(): string {
    return this.formatNumber(Math.floor(REPORTS_DATA.totals.lastMonthDiagnoses / 10000) * 10000);
  }

  setPeriod(period: DonatePeriod): void {
    if (period === this.period) return;
    this.period = period;
    this.presetAmount = DEFAULT_AMOUNT[period];
    this.customAmount = '';
  }

  setAmount(amount: number): void {
    this.presetAmount = amount;
    this.customAmount = '';
  }

  onCustomAmount(event: Event): void {
    const input = event.target as HTMLInputElement;
    let digits = input.value.replace(/\D/g, '').replace(/^0+/, '').slice(0, 6);
    if (digits && parseInt(digits, 10) > MAX_AMOUNT) {
      digits = String(MAX_AMOUNT);
    }
    this.customAmount = digits;
    // El campo se queda solo con los dígitos aunque el valor del modelo no cambie
    input.value = digits;
  }

  /** Enlace de la pregunta «¿Y si no vivo en España?» para quien tributa en España con el navegador en otra zona horaria. */
  showSpanishDeduction(): void {
    this.paysTaxInSpain = true;
    this.analyticsService.trackEvent('Donate page - spain tax link', { from: this.source, event_label: this.source });
    this.scrollToBox();
  }

  toggleTaxDetails(): void {
    this.showTaxDetails = !this.showTaxDetails;
  }

  /** Pasa al formulario de Donorbox con el importe y la frecuencia ya puestos. */
  startDonation(): void {
    const params = new URLSearchParams({
      default_interval: this.isMonthly ? 'm' : 'o',
      amount: String(this.amount),
      // El importe se ha elegido en euros: sin esto Donorbox lo enseñaría en la moneda local del donante
      currency: 'eur',
      language: this.donorboxLanguage()
    }).toString();
    // La URL solo lleva constantes, un número y un idioma de la lista: es seguro marcarla como de confianza
    this.donorboxEmbedUrl = this.sanitizer.bypassSecurityTrustResourceUrl(`https://donorbox.org/embed/${DONORBOX_CAMPAIGN}?${params}`);
    this.donorboxPageUrl = `https://donorbox.org/${DONORBOX_CAMPAIGN}?${params}`;
    this.step = 2;
    this.loadDonorboxScript();
    this.analyticsService.trackEvent('Donate page - start', {
      from: this.source,
      amount: this.amount,
      interval: this.period,
      spainTax: this.paysTaxInSpain,
      event_label: `${this.period}-${this.amount}`
    });
    this.scrollToBox();
  }

  backToAmount(): void {
    this.step = 1;
    this.donorboxEmbedUrl = null;
    this.scrollToBox();
  }

  /** Botón del final de la página: vuelve a la caja de donación. */
  goToBox(): void {
    this.scrollToBox();
    this.donateBox?.nativeElement.focus({ preventScroll: true });
  }

  /**
   * Parte un texto alrededor de «DxGPT» para que la marca no pase a mayúsculas en los títulos
   * con text-transform: uppercase. Se guarda por texto para no crear un objeto en cada pintado.
   */
  splitBrand(text: string): { before: string; after: string } | null {
    if (!this.brandSplits.has(text)) {
      const index = text ? text.indexOf('DxGPT') : -1;
      this.brandSplits.set(text, index === -1 ? null : {
        before: text.slice(0, index),
        after: text.slice(index + 'DxGPT'.length)
      });
    }
    return this.brandSplits.get(text) ?? null;
  }

  formatEuros(value: number): string {
    try {
      // narrowSymbol: «€» en todos los idiomas (sin él, en ucraniano saldría «EUR»)
      return this.formatter('eur', { style: 'currency', currency: 'EUR', currencyDisplay: 'narrowSymbol', maximumFractionDigits: 0 }).format(value);
    } catch {
      return `${value} €`;
    }
  }

  formatNumber(value: number): string {
    try {
      return this.formatter('int', { maximumFractionDigits: 0 }).format(value);
    } catch {
      return String(value);
    }
  }

  trackFallbackClick(): void {
    this.analyticsService.trackEvent('Donate page - open Donorbox', { from: this.source, event_label: this.source });
  }

  private formatter(kind: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
    // Los textos en portugués son de Portugal: «100 €», no «€ 100»
    const current = this.translate.currentLang || 'en';
    const lang = current === 'pt' ? 'pt-PT' : current;
    const key = `${lang}:${kind}`;
    let format = this.formatters.get(key);
    if (!format) {
      // Con separador de miles también en las cifras de cuatro dígitos («1.200», no «1200»)
      format = new Intl.NumberFormat(lang, { ...options, useGrouping: 'always' } as unknown as Intl.NumberFormatOptions);
      this.formatters.set(key, format);
    }
    return format;
  }

  private donorboxLanguage(): string {
    const lang = (this.translate.currentLang || 'en').split('-')[0].toLowerCase();
    if (lang === 'ca') return 'es';
    return DONORBOX_LANGUAGES.includes(lang) ? lang : 'en';
  }

  private isInSpain(): boolean {
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return SPAIN_TIME_ZONES.includes(timeZone);
    } catch {
      return false;
    }
  }

  private scrollToBox(): void {
    if (!this.isBrowser) return;
    requestAnimationFrame(() => {
      this.donateBox?.nativeElement.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
  }

  /**
   * Script de Donorbox que ajusta la altura del formulario. Solo se pide aquí y al empezar
   * a donar, nunca en las páginas donde se escribe texto clínico.
   */
  private loadDonorboxScript(): void {
    if (!this.isBrowser || document.querySelector('script[data-donorbox-widget]')) return;
    const script = document.createElement('script');
    script.async = true;
    script.src = DONORBOX_WIDGET_SRC;
    script.setAttribute('paypalExpress', 'false');
    script.setAttribute('data-donorbox-widget', 'true');
    document.body.appendChild(script);
  }
}
