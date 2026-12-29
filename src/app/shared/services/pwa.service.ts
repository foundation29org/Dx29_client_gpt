import { Inject, Injectable, PLATFORM_ID, DOCUMENT } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';

import { AnalyticsService } from './analytics.service';
import { TenantDetectorService } from './tenant-detector.service';
import { getDisplayMode } from '../utils/display-mode';

/**
 * DxGPT instalable en el móvil (PWA): manifest.webmanifest y etiquetas de index.html, más el
 * service worker sin caché de src/sw.js. Aquí se registra el worker y se mide:
 * - pwa_install (App Insights y GA4) cuando el navegador instala la app (evento appinstalled;
 *   Safari en iPhone no lo emite).
 * - pwa_launch (solo App Insights, sin depender del consentimiento de cookies) al abrir la app
 *   instalada. En GA4 lo mismo se ve con el parámetro display_mode (analytics.service.ts).
 */
@Injectable({
  providedIn: 'root'
})
export class PwaService {
  private initialized = false;

  constructor(
    private analyticsService: AnalyticsService,
    private tenantDetector: TenantDetectorService,
    @Inject(DOCUMENT) private document: Document,
    @Inject(PLATFORM_ID) private platformId: Object
  ) {}

  init(): void {
    if (this.initialized || !isPlatformBrowser(this.platformId)) return;
    this.initialized = true;
    const win = this.document.defaultView;
    if (!win) return;

    // SaludGPT usa el mismo index.html: no se ofrece instalarlo con el nombre y el icono de DxGPT
    if (this.tenantDetector.detectTenant() === 'salud-gpt') {
      this.document.querySelectorAll('link[rel="manifest"], link[rel="apple-touch-icon"], meta[name="apple-mobile-web-app-title"]')
        .forEach((element) => element.remove());
      return;
    }

    // Dentro del iframe de una integración no se instala nada
    if (win.self !== win.top) return;

    win.addEventListener('appinstalled', () => this.analyticsService.trackEvent('pwa_install'));
    if (getDisplayMode(win) === 'standalone') {
      this.analyticsService.trackEvent('pwa_launch', {}, null);
    }

    this.registerServiceWorker(win);
  }

  private registerServiceWorker(win: Window): void {
    if (!('serviceWorker' in win.navigator)) return;
    const register = () => {
      // updateViaCache 'none': el navegador busca versiones nuevas de sw.js sin pasar por su caché
      win.navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })
        .catch((error) => console.warn('No se pudo registrar el service worker', error));
    };
    // Después de la carga, para no competir con lo que pinta la página
    if (this.document.readyState === 'complete') {
      register();
    } else {
      win.addEventListener('load', register, { once: true });
    }
  }
}
