import { Injectable } from '@angular/core';
import type { ApplicationInsights, ITelemetryItem } from '@microsoft/applicationinsights-web';
import { environment } from 'environments/environment';
import { redactUrlParams } from '../utils/url-privacy';

// El SDK manda la URL de la página (uri) y la de procedencia (refUri) en cada vista de página y en
// sus tiempos de carga (browserTimings); las de entrada pueden traer el caso o datos del paciente
function redactTelemetryUrls(item: ITelemetryItem): boolean {
  const containers = [item.baseData, item.baseData?.['properties'], item.data];
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue;
    for (const field of ['uri', 'refUri']) {
      if (typeof container[field] === 'string') {
        container[field] = redactUrlParams(container[field]);
      }
    }
  }
  return true;
}

@Injectable({
  providedIn: "root"
})
export class InsightsService {
  private appInsights?: ApplicationInsights;
  private initialized = false;
  private initializationPromise?: Promise<void>;
  private queuedTelemetry: Array<() => void> = [];

  constructor() {
    // Diferir la carga de App Insights para no bloquear el render inicial
    if (typeof window !== 'undefined') {
      this.deferredInit();
    }
  }

  private deferredInit(): void {
    if (typeof window === 'undefined') return;

    // Usar requestIdleCallback si está disponible, sino setTimeout
    if ('requestIdleCallback' in window) {
      (window as any).requestIdleCallback(() => this.initialize(), { timeout: 2000 });
    } else {
      setTimeout(() => this.initialize(), 100);
    }
  }

  private initialize(): void {
    if (typeof window === 'undefined' || this.initialized || this.initializationPromise) return;

    this.initializationPromise = import('@microsoft/applicationinsights-web')
      .then(({ ApplicationInsights }) => {
        this.appInsights = new ApplicationInsights({
          config: {
            instrumentationKey: environment.INSTRUMENTATION_KEY,
            disableFetchTracking: true,
            disableAjaxTracking: true,
            enableAutoRouteTracking: false,
            autoTrackPageVisitTime: false,
            loggingLevelConsole: 1,
            // El SDK usa "unload" por defecto para hacer flush de telemetría al salir, pero un
            // handler de "unload" en el frame principal impide que el navegador restaure la página
            // desde el back/forward cache (bfcache). Se excluye aquí: el SDK sigue haciendo flush
            // igualmente con "pagehide"/"visibilitychange", que sí son compatibles con bfcache.
            disablePageUnloadEvents: ['unload'],
          }
        });
        this.appInsights.loadAppInsights();
        this.appInsights.addTelemetryInitializer(redactTelemetryUrls);
        this.initialized = true;
        this.flushQueuedTelemetry();
      })
      .catch((error: unknown) => {
        console.error('No se pudo inicializar Application Insights', error);
      })
      .finally(() => {
        this.initializationPromise = undefined;
      });
  }

  private enqueueTelemetry(sendTelemetry: () => void): void {
    if (typeof window === 'undefined') return;

    if (this.initialized) {
      sendTelemetry();
      return;
    }

    this.queuedTelemetry.push(sendTelemetry);
  }

  private flushQueuedTelemetry(): void {
    const queuedTelemetry = [...this.queuedTelemetry];
    this.queuedTelemetry = [];
    queuedTelemetry.forEach(sendTelemetry => sendTelemetry());
  }

  trackEvent(eventName: string, properties?: { [key: string]: any }) {
    // Siempre incluir tenantId en las propiedades
    const enhancedProperties = {
      ...properties,
      tenantId: environment.tenantId,
      timestamp: new Date().toISOString(),
      environment: environment.production ? 'production' : 'development'
    };

    this.enqueueTelemetry(() => {
      const appInsights = this.appInsights;
      if (!appInsights) return;

      if(environment.production){
        appInsights.trackEvent({ name: eventName }, enhancedProperties);
      }else{
        appInsights.trackEvent({ name: eventName }, enhancedProperties);
        console.log(`[${environment.tenantId}] ${eventName}`, enhancedProperties);
      }
    });
  }

  // Envía ya (vía beacon) lo pendiente, sin esperar al siguiente lote: tras ocultarse la página
  // puede no haber otra oportunidad
  flushOnPageHide() {
    this.appInsights?.onunloadFlush();
  }

  trackPageView(pageName: string, properties?: { [key: string]: any }) {
    const enhancedProperties = {
      ...properties,
      tenantId: environment.tenantId,
      timestamp: new Date().toISOString(),
      environment: environment.production ? 'production' : 'development'
    };

    this.enqueueTelemetry(() => {
      const appInsights = this.appInsights;
      if (!appInsights) return;

      if(environment.production){
        appInsights.trackPageView({ name: pageName, properties: enhancedProperties });
      }else{
        console.log(`[${environment.tenantId}] Page View: ${pageName}`, enhancedProperties);
      }
    });
  }

  trackException(exception: unknown) {
    // Asegurar que App Insights esté inicializado
    if (!this.initialized) {
      this.initialize();
    }

    // Un 4xx del servidor es la petición rechazada, no un fallo de la app: como
    // excepción dispara "errors dxgpt". 401/403 sí apuntan a configuración rota.
    const httpError = exception as { name?: string; status?: number; url?: string | null; error?: any };
    if (httpError?.name === 'HttpErrorResponse' && typeof httpError.status === 'number'
      && httpError.status >= 400 && httpError.status < 500
      && httpError.status !== 401 && httpError.status !== 403) {
      this.trackEvent('HttpRequestRejected', {
        status: httpError.status,
        url: httpError.url || '',
        message: typeof httpError.error?.message === 'string' ? httpError.error.message : ''
      });
      return;
    }

    // Un Error se envía tal cual: JSON.stringify da "{}" porque message y stack
    // no son enumerables, y era una de cada cinco excepciones de navegador.
    let error: Error;
    if (exception instanceof Error) {
      error = exception;
    } else if (typeof exception === 'string') {
      error = new Error(exception);
    } else if (typeof exception === 'object') {
      let serialized: string;
      try {
        serialized = JSON.stringify(exception);
      } catch {
        // Referencias circulares: registrar el error no puede romper a quien lo llama.
        serialized = String(exception);
      }
      error = new Error(serialized);
    } else {
      error = new Error(String(exception));
    }

    const enhancedException = {
      exception: error,
      properties: {
        tenantId: environment.tenantId,
        timestamp: new Date().toISOString(),
        environment: environment.production ? 'production' : 'development'
      }
    };

    this.enqueueTelemetry(() => {
      const appInsights = this.appInsights;
      if (!appInsights) return;

      if(environment.production){
        appInsights.trackException(enhancedException);
      }else{
        console.log(`[${environment.tenantId}] Exception:`, enhancedException);
      }
    });
  }
}
