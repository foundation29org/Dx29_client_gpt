import { Inject, Injectable, NgZone, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { BehaviorSubject } from 'rxjs';
import { BrandingService } from './branding.service';

/** Acción del usuario tras la que tiene sentido pedir una donación. */
export type DonatePromptTrigger = 'rating' | 'download' | 'share' | 'copy';

const STORAGE_KEY = 'dxgptDonatePrompt';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Después de mostrarse, el aviso no vuelve a salir en este tiempo. */
const REST_AFTER_SHOWN_DAYS = 30;
/** Después de pulsar «Donar» se deja más margen: o ya ha donado o ha decidido que no. */
const REST_AFTER_CLICK_DAYS = 180;
/** Espera para no pisar el mensaje de confirmación de la propia acción. */
const SHOW_DELAY_MS = 1500;

/**
 * Decide cuándo se muestra el aviso de donación de la pantalla de resultados.
 * Sale justo después de que el usuario saque provecho del resultado (lo valora bien,
 * lo descarga, lo comparte o lo copia), como mucho una vez por visita y respetando
 * el descanso guardado en el navegador.
 */
@Injectable({ providedIn: 'root' })
export class DonatePromptService {
  /** Acción que ha provocado el aviso visible, o null si no hay ninguno. */
  readonly active$ = new BehaviorSubject<DonatePromptTrigger | null>(null);

  private shownThisVisit = false;
  private pending: ReturnType<typeof setTimeout> | null = null;

  constructor(private brandingService: BrandingService, private zone: NgZone, @Inject(PLATFORM_ID) private platformId: Object) {}

  request(trigger: DonatePromptTrigger): void {
    if (!isPlatformBrowser(this.platformId) || this.shownThisVisit || this.pending) return;
    if (!this.brandingService.shouldShowResultsDonate()) return;
    // Incrustado en la web de un tercero no se pide dinero encima de su página
    if (this.isEmbedded()) return;
    if (Date.now() < this.readRestUntil()) return;

    this.pending = setTimeout(() => {
      this.pending = null;
      this.shownThisVisit = true;
      this.saveRest(REST_AFTER_SHOWN_DAYS);
      // Dentro de la zona de Angular: algunas llamadas llegan desde SweetAlert, que va por fuera
      this.zone.run(() => this.active$.next(trigger));
    }, SHOW_DELAY_MS);
  }

  /** El usuario ha pulsado «Donar». */
  accept(): void {
    this.saveRest(REST_AFTER_CLICK_DAYS);
    this.active$.next(null);
  }

  dismiss(): void {
    this.active$.next(null);
  }

  /** Al salir de la pantalla de resultados: ni aviso visible ni aviso en espera. */
  cancel(): void {
    if (this.pending) {
      clearTimeout(this.pending);
      this.pending = null;
    }
    this.active$.next(null);
  }

  private isEmbedded(): boolean {
    try {
      return window.self !== window.top;
    } catch {
      return true;
    }
  }

  private readRestUntil(): number {
    try {
      return Number(localStorage.getItem(STORAGE_KEY)) || 0;
    } catch {
      return 0;
    }
  }

  private saveRest(days: number): void {
    try {
      localStorage.setItem(STORAGE_KEY, String(Date.now() + days * DAY_MS));
    } catch {
      // Sin almacenamiento el límite se queda en una vez por visita
    }
  }
}
