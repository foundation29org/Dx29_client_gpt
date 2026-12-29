import { Injectable, Inject, DOCUMENT } from '@angular/core';

import { environment } from 'environments/environment';
import { InsightsService } from './azureInsights.service';
import { getDisplayMode } from '../utils/display-mode';

declare let gtag: any;

// Mantener Hotjar desactivado sin alterar la implementación de GA/Ads
// verificada en producción en la versión 0.0133.
const HOTJAR_ENABLED = false;

// Lo único que va a GA4 (Google) de las propiedades de un evento. El resto (myuuid,
// permalinkId, datos del iframe, nombres de archivo…) solo va a App Insights.
const GA4_ALLOWED_PARAMS = ['event_label', 'elapsed_seconds', 'vote', 'model', 'isInIframe', 'tenantId', 'timestamp'];

// /result/<id>: el id basta para abrir el informe
const RESULT_PATH = /^\/result\/[^/]+/;

// Parámetros con los que las integraciones (iframe o enlace) pasan el caso, el paciente o el
// centro (iframe-params.service.ts). GA4 manda la URL con la query en cada evento. codpaciente,
// numerohc y episodio llegan desde una historia clínica que abre dxgpt.app.
const INTEGRATION_URL_PARAMS = [
  'medicalText', 'id_paciente', 'centro', 'ambito', 'especialidad', 'turno', 'servicio',
  'codpaciente', 'numerohc', 'episodio'
];

// Cookies de GA4 (_ga, _ga_<id>), Google Ads (_gcl_*) y Hotjar (_hj*): se borran al retirar el
// consentimiento. Google Ads también puede dejar _gcl_* en localStorage.
const ANALYTICS_STORAGE_KEY = /^(_ga|_gid|_gat|_gcl_|_hj)/;

// Pasarela de etiquetas de Google (fragmento de Cloudflare en la zona dxgpt.app, 01/12/2026): el
// gtag.js de la etiqueta de pago AW-16829919003 se sirve desde /exy7/ del propio dominio y el
// fragmento reenvía a Google. Solo dxgpt.app pasa por Cloudflare: eu.dxgpt.app va directo a Azure y
// sigue cargando desde googletagmanager.com. GA4 (conversiones del Grant) no pasa por la pasarela.
const GOOGLE_TAG_GATEWAY_PATH = '/exy7/';
const GOOGLE_TAG_GATEWAY_HOSTS = ['dxgpt.app'];

const CONSENT_DENIED = {
  analytics_storage: 'denied', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied'
};
const CONSENT_GRANTED = {
  analytics_storage: 'granted', ad_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted'
};

@Injectable({
  providedIn: 'root'
})
export class AnalyticsService {
  
  private googleAnalyticsLoaded = false;
  private googleAdsLoaded = false;
  // Script insertado y aún sin cargar: evita insertarlo dos veces si se acepta, se rechaza y se
  // vuelve a aceptar mientras carga
  private googleAnalyticsPending = false;
  private googleAdsPending = false;
  private hotjarLoaded = false;
  private cookieConsentGiven = false;
  // Se ha insertado el script de GA, Ads o Hotjar en este documento (haya terminado de cargar o no)
  private trackingScriptsRequested = false;
  // gtag real mientras está sustituido por uno vacío tras retirar el consentimiento
  private pausedGtag?: (...args: any[]) => void;
  // URL con la que se abrió el documento, antes de que el usuario navegue
  private readonly landingUrl: string;

  constructor(
    private insightsService: InsightsService,
    @Inject(DOCUMENT) private document: Document
  ) {
    this.landingUrl = this.document?.defaultView?.location?.href || '';
  }

  /**
   * Marca que el usuario ha dado consentimiento para cookies (GDPR)
   * y carga los scripts de analytics
   */
  setCookieConsent(consent: boolean): void {
    this.cookieConsentGiven = consent;
    if (consent) {
      this.resumeTracking();
      this.loadGoogleAnalytics();
      this.loadGoogleAds();
      if (HOTJAR_ENABLED) {
        this.loadHotjar();
      }
    } else {
      this.stopTracking();
    }
  }

  /**
   * Verifica si se tiene consentimiento de cookies
   */
  hasCookieConsent(): boolean {
    return this.cookieConsentGiven;
  }

  /**
   * Si en este documento se llegó a pedir GA, Ads o Hotjar. Tras retirar el consentimiento, solo
   * una recarga quita esos scripts de la página.
   */
  hasLoadedTrackingScripts(): boolean {
    return this.trackingScriptsRequested;
  }

  /**
   * El usuario rechaza las cookies en el banner, o las retira tras aceptarlas: además de parar
   * el seguimiento se borran las cookies de analítica. (Si el banner no llega a cargar se llama
   * solo a setCookieConsent(false): no se sabe qué eligió y sus cookies se conservan.)
   */
  withdrawCookieConsent(): void {
    this.setCookieConsent(false);
    this.deleteAnalyticsStorage();
  }

  /**
   * Google no documenta cómo parar gtag.js ya cargado: ga-disable-<id> solo está documentado
   * antes de cualquier gtag(), y con el consentimiento denegado las etiquetas siguen mandando
   * pings sin cookies. Aquí se corta lo que depende de la app; app.component recarga la página
   * para quitar el script.
   */
  private stopTracking(): void {
    const win = this.document?.defaultView as any;
    if (!win) return;

    const analyticsId = this.getGoogleAnalyticsId();
    if (analyticsId) {
      win[`ga-disable-${analyticsId}`] = true;
    }

    if (typeof win.gtag === 'function' && !this.pausedGtag) {
      win.gtag('consent', 'update', CONSENT_DENIED);
      // Las llamadas directas a gtag (navbar, feedback, conversión de Ads…) dejan de llegar a Google
      this.pausedGtag = win.gtag;
      win.gtag = () => {};
    }
  }

  /** Vuelve a aceptar en el mismo documento, sin recarga de por medio */
  private resumeTracking(): void {
    const win = this.document?.defaultView as any;
    if (!win) return;

    const analyticsId = this.getGoogleAnalyticsId();
    if (analyticsId) {
      delete win[`ga-disable-${analyticsId}`];
    }

    if (this.pausedGtag) {
      win.gtag = this.pausedGtag;
      this.pausedGtag = undefined;
      win.gtag('consent', 'update', CONSENT_GRANTED);
    }
  }

  private deleteAnalyticsStorage(): void {
    const win = this.document?.defaultView;
    const hostname = win?.location?.hostname;
    if (!win || !hostname) return;

    // gtag guarda _ga en el dominio más alto que admite (.dxgpt.app también desde eu.dxgpt.app):
    // se borra sin dominio y con cada dominio padre
    const labels = hostname.split('.');
    const domains = [''];
    for (let i = 0; i < labels.length - 1; i++) {
      domains.push(`; domain=.${labels.slice(i).join('.')}`);
    }

    try {
      for (const entry of this.document.cookie.split(';')) {
        const name = entry.split('=')[0].trim();
        if (!ANALYTICS_STORAGE_KEY.test(name)) continue;
        for (const domain of domains) {
          this.document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${domain}`;
        }
      }

      const storage = win.localStorage;
      for (let i = storage.length - 1; i >= 0; i--) {
        const key = storage.key(i);
        if (key && ANALYTICS_STORAGE_KEY.test(key)) {
          storage.removeItem(key);
        }
      }
    } catch (error) {
      console.warn('No se pudieron borrar las cookies de analítica', error);
    }
  }

  /**
   * Carga Google Analytics dinámicamente (solo tras consentimiento en EU mode)
   */
  loadGoogleAnalytics(gaId?: string): void {
    if (this.googleAnalyticsLoaded || this.googleAnalyticsPending || !this.document || this.isUntrackedDocument()) return;

    const analyticsId = gaId || this.getGoogleAnalyticsId();
    if (!analyticsId) return;

    // Crear el script de gtag
    const script = this.document.createElement('script');
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${analyticsId}`;
    script.onerror = () => { this.googleAnalyticsPending = false; };

    script.onload = () => {
      this.googleAnalyticsPending = false;
      // Consentimiento retirado mientras cargaba el script
      if (!this.cookieConsentGiven) return;

      // Inicializar gtag
      (window as any).dataLayer = (window as any).dataLayer || [];
      function gtag(...args: any[]) {
        (window as any).dataLayer.push(arguments);
      }
      (window as any).gtag = gtag;
      gtag('js', new Date());
      // display_mode va en todos los eventos de GA4: 'standalone' si se abrió desde la app
      // instalada (pwa.service.ts). Para verlo en informes hay que darlo de alta como
      // dimensión personalizada de evento en GA4.
      gtag('config', analyticsId, {
        ...this.getReferrerParams(),
        display_mode: getDisplayMode(this.document.defaultView)
      });

      this.googleAnalyticsLoaded = true;
    };

    this.googleAnalyticsPending = true;
    this.trackingScriptsRequested = true;
    this.document.head.appendChild(script);
  }

  /**
   * Carga Google Ads dinámicamente (para tracking de conversiones)
   */
  loadGoogleAds(): void {
    if (this.googleAdsLoaded || this.googleAdsPending || !this.document || this.isUntrackedDocument()) return;

    const adsConfig = this.getGoogleAdsConfig();
    if (!adsConfig) return;

    this.googleAdsPending = true;
    this.trackingScriptsRequested = true;
    const host = this.document.location?.hostname ?? '';
    this.insertGoogleAdsScript(adsConfig, GOOGLE_TAG_GATEWAY_HOSTS.includes(host));
  }

  private insertGoogleAdsScript(adsConfig: { primaryId: string; secondaryId?: string }, viaGateway: boolean): void {
    // Crear el script de Google Ads
    const script = this.document.createElement('script');
    script.async = true;
    script.src = viaGateway
      ? GOOGLE_TAG_GATEWAY_PATH
      : `https://www.googletagmanager.com/gtag/js?id=${adsConfig.primaryId}`;
    script.onerror = () => {
      script.remove();
      // Si la pasarela falla, se carga directo desde Google
      if (viaGateway && this.cookieConsentGiven) {
        this.insertGoogleAdsScript(adsConfig, false);
        return;
      }
      this.googleAdsPending = false;
    };

    script.onload = () => {
      this.googleAdsPending = false;
      // Consentimiento retirado mientras cargaba el script
      if (!this.cookieConsentGiven) return;

      // Asegurar que dataLayer existe
      (window as any).dataLayer = (window as any).dataLayer || [];
      
      // Si gtag no existe, crearlo
      if (!(window as any).gtag) {
        (window as any).gtag = function() {
          (window as any).dataLayer.push(arguments);
        };
        (window as any).gtag('js', new Date());
      }
      
      const gtag = (window as any).gtag;
      
      // Configurar Google Ads
      gtag('config', adsConfig.primaryId, this.getReferrerParams());
      if (adsConfig.secondaryId) {
        gtag('config', adsConfig.secondaryId, this.getReferrerParams());
      }

      this.googleAdsLoaded = true;
    };

    this.document.head.appendChild(script);
  }

  /**
   * GA y Google Ads no se cargan en un documento abierto en /result/<id> o con parámetros de
   * integración en la query: el id o el caso irían a Google en la URL de cada evento. Se mira
   * la URL de entrada y la actual. /result/ se abre siempre como documento aparte
   * (permalink-page.guards.ts), así que no se llega a ella con GA ya cargado.
   */
  private isUntrackedDocument(): boolean {
    const currentUrl = this.document?.defaultView?.location?.href || '';
    return this.carriesCaseData(this.landingUrl) || this.carriesCaseData(currentUrl);
  }

  private carriesCaseData(url: string): boolean {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      // iframe-params.service.ts también lee los parámetros del fragmento (#medicalText=…)
      const hashParams = new URLSearchParams(parsed.hash.slice(1));
      return RESULT_PATH.test(parsed.pathname) ||
        INTEGRATION_URL_PARAMS.some((key) => parsed.searchParams.has(key) || hashParams.has(key));
    } catch {
      return false;
    }
  }

  /**
   * Una pestaña abierta desde un permalink o desde una URL de integración trae esa URL como
   * referrer: va a Google sin el id y sin esos parámetros.
   */
  private getReferrerParams(): { page_referrer?: string } {
    const referrer = this.document?.referrer || '';
    if (!this.carriesCaseData(referrer)) return {};
    const parsed = new URL(referrer);
    parsed.pathname = parsed.pathname.replace(RESULT_PATH, '/result/:id');
    INTEGRATION_URL_PARAMS.forEach((key) => parsed.searchParams.delete(key));
    parsed.hash = '';
    return { page_referrer: parsed.toString() };
  }

  /**
   * Obtiene la configuración de Google Ads según el tenant
   * DxGPT (incluyendo versión EU) usa Google Ads
   */
  private getGoogleAdsConfig(): { primaryId: string; secondaryId?: string } | null {
    const tenantsWithGoogleAds = ['dxgpt-prod', 'dxeugpt', 'dxeugpt-prod'];
    
    if (tenantsWithGoogleAds.includes(environment.tenantId)) {
      return {
        // Paid: única cuenta Ads con conversión web directa activa.
        primaryId: 'AW-16829919003'
        // Grant histórico (no cargar): AW-335378785.
        // Grant recibe `diagnosis_finished` desde la conversión importada de GA4.
      };
    }
    return null;
  }

  /**
   * Carga Hotjar dinámicamente
   */
  loadHotjar(): void {
    if (this.hotjarLoaded || !this.document || this.isUntrackedDocument()) return;
    
    // Hotjar solo para tenants habilitados en producción
    const tenantsWithHotjar = ['dxgpt-prod', 'dxeugpt', 'dxeugpt-prod'];
    if (!environment.production || !tenantsWithHotjar.includes(environment.tenantId)) return;

    const hotjarSiteId = environment.hotjarSiteId;
    if (!hotjarSiteId) return;

    ((h: any, o: Document, t: string, j: string, a?: any, r?: any) => {
      h.hj = h.hj || function() {
        (h.hj.q = h.hj.q || []).push(arguments);
      };
      h._hjSettings = { 
        hjid: hotjarSiteId, 
        hjsv: 6,
        cookieDomain: window.location.hostname,
        cookieSecure: true,
        cookieSameSite: 'Lax'
      };
      a = o.getElementsByTagName('head')[0];
      r = o.createElement('script');
      r.async = 1;
      r.defer = true;
      r.src = t + h._hjSettings.hjid + j + h._hjSettings.hjsv;
      a?.appendChild(r);
    })(window as any, this.document, 'https://static.hotjar.com/c/hotjar-', '.js?sv=');

    this.hotjarLoaded = true;
    this.trackingScriptsRequested = true;
  }

  /**
   * Obtiene el ID de Google Analytics según el tenant
   * Solo los tenants públicos de DxGPT cargan analytics de marketing.
   * Los tenants internos sanitarios usan Application Insights/server logs.
   */
  private getGoogleAnalyticsId(): string | null {
    const tenantsWithGoogleAnalytics = ['dxgpt-prod', 'dxeugpt', 'dxeugpt-prod'];
    if (!tenantsWithGoogleAnalytics.includes(environment.tenantId)) return null;

    const gaIds: { [key: string]: string } = {
      'dxgpt-prod': 'G-2FZQ49SRWY',
      'dxeugpt': 'G-2FZQ49SRWY',
      'dxeugpt-prod': 'G-2FZQ49SRWY',
    };
    return gaIds[environment.tenantId] || null;
  }

  /**
   * Verifica si Google Analytics está disponible
   */
  isGoogleAnalyticsAvailable(): boolean {
    return this.cookieConsentGiven && this.googleAnalyticsLoaded && typeof gtag !== 'undefined';
  }

  /**
   * Envía un evento a App Insights y a GA4. A GA4 solo van las propiedades de
   * GA4_ALLOWED_PARAMS. gaEventName es el nombre para GA4 cuando el de App Insights lleva
   * datos que no deben ir a Google (diagnóstico, centro…); con null no se manda a GA4.
   */
  trackEvent(eventName: string, properties?: { [key: string]: any }, gaEventName: string | null = eventName) {
    const enhancedProperties = {
      ...properties,
      tenantId: environment.tenantId,
      timestamp: new Date().toISOString()
    };

    // Enviar a Azure Application Insights (siempre funciona)
    this.insightsService.trackEvent(eventName, enhancedProperties);

    // Enviar a Google Analytics (si está disponible)
    if (gaEventName) {
      this.trackGoogleAnalyticsEvent(gaEventName, enhancedProperties);
    }
  }

  /**
   * Envía una vista de página a ambos sistemas
   */
  trackPageView(pageName: string, properties?: { [key: string]: any }) {
    const enhancedProperties = {
      ...properties,
      tenantId: environment.tenantId,
      timestamp: new Date().toISOString()
    };

    // Enviar a Azure Application Insights
    this.insightsService.trackPageView(pageName, enhancedProperties);
  }

  /**
   * Envía una excepción a Azure Application Insights
   */
  trackException(exception: any) {
    this.insightsService.trackException(exception);
  }

  /**
   * Envía evento específico para parámetros de iframe
   */
  trackIframeParameters(params: any) {
    const eventName = 'iframe_parameters_received';
    const properties = {
      centro: params.centro || '',
      ambito: params.ambito || '',
      especialidad: params.especialidad || '',
      isInIframe: params.isInIframe || false
    };

    this.trackEvent(eventName, properties);
  }

  /**
   * Envía evento de búsqueda
   */
  trackSearch(searchTerm: string, resultsCount?: number) {
    this.trackEvent('search_performed', {
      searchTerm,
      resultsCount: resultsCount || 0
    });
  }

  /**
   * Envía evento de descarga
   */
  trackDownload(fileName: string, fileType: string) {
    this.trackEvent('file_download', {
      fileName,
      fileType
    });
  }

  /**
   * Envía evento de clic en botón
   */
  trackButtonClick(buttonName: string, location: string) {
    this.trackEvent('button_click', {
      buttonName,
      location
    });
  }

  // Métodos privados para Google Analytics

  private trackGoogleAnalyticsEvent(eventName: string, properties: any) {
    // No enviar eventos si no hay consentimiento (para EU mode) o si GA no está cargado
    if (!this.isGoogleAnalyticsAvailable()) {
      return;
    }

    const allowedProperties: { [key: string]: any } = {};
    for (const key of GA4_ALLOWED_PARAMS) {
      if (properties[key] !== undefined) {
        allowedProperties[key] = properties[key];
      }
    }

    try {
      gtag('event', eventName, {
        'event_category': 'Custom',
        'event_label': properties.tenantId,
        'tenant_id': properties.tenantId,
        ...allowedProperties
      });
    } catch (error) {
      console.warn('Google Analytics no disponible:', error);
    }
  }
}
