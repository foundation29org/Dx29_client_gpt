import { Inject, Injectable, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, firstValueFrom, of } from 'rxjs';
import { catchError, filter, map, tap, timeout } from 'rxjs/operators';
import { TenantDetectorService } from './tenant-detector.service';

export interface BrandingConfig {
  name: string;
  displayName: string;
  description: string;
  euMode?: boolean;
  /** ISO 3166-1 alpha-2. Set when every patient of the tenant lives in one country: it is then used without asking. */
  patientCountry?: string;
  colors: {
    primary: string;
    secondary: string;
    accent: string;
    background: string;
    text: string;
    contrastText: string;
    sidebar: string;
    backgroundDark: string;
    rating: string; // Added rating color
  };
  logos: {
    header: string;
    footer: string;
    f29Dark: string;
    favicon: string;
  };
  links: {
    donate: string | null;
    beta: boolean | null;
    foundation: string;
    support: string;
  };
  backgrounds: {
    aboutUs: {
      gradient: string;
      overlay: string;
    };
  };
}

export interface BrandingConfigs {
  [key: string]: BrandingConfig;
}

@Injectable({
  providedIn: 'root'
})
export class BrandingService {
  private brandingConfigSubject = new BehaviorSubject<BrandingConfig | null>(null);
  public brandingConfig$ = this.brandingConfigSubject.asObservable();

  private currentTenant: string = 'dxgpt'; // Default tenant

  constructor(
    private http: HttpClient,
    private tenantDetector: TenantDetectorService,
    @Inject(PLATFORM_ID) private platformId: Object
  ) {
    // Detectar tenant autom?ticamente
    this.currentTenant = this.tenantDetector.detectTenant();
    if (isPlatformBrowser(this.platformId)) {
      this.loadBrandingConfig();
    }
  }

  /**
   * Establece el tenant actual y carga su configuraci?n
   */
  setTenant(tenant: string): void {
    this.currentTenant = tenant;
    this.loadBrandingConfig();
  }

  /**
   * Obtiene el tenant actual
   */
  getCurrentTenant(): string {
    return this.currentTenant;
  }

  /**
   * Carga la configuraci?n de branding desde el archivo JSON
   */
  private loadBrandingConfig(): void {
    this.http.get<BrandingConfigs>('assets/config/branding-config.json')
      .pipe(
        map(configs => configs[this.currentTenant] || configs['dxgpt']), // Fallback a dxgpt
        tap(config => {
          this.brandingConfigSubject.next(config);
          this.applyBrandingStyles(config);
        })
      )
      .subscribe();
  }

  /**
   * Genera un color m?s oscuro para hover basado en el color primario
   */
  private generateHoverColor(color: string): string {
    // Convertir hex a RGB
    const hex = color.replace('#', '');
    const r = parseInt(hex.substr(0, 2), 16);
    const g = parseInt(hex.substr(2, 2), 16);
    const b = parseInt(hex.substr(4, 2), 16);
    
    // Oscurecer el color (reducir en 20%)
    const darkenFactor = 0.8;
    const newR = Math.round(r * darkenFactor);
    const newG = Math.round(g * darkenFactor);
    const newB = Math.round(b * darkenFactor);
    
    // Convertir de vuelta a hex
    return `#${newR.toString(16).padStart(2, '0')}${newG.toString(16).padStart(2, '0')}${newB.toString(16).padStart(2, '0')}`;
  }

  /**
   * Aplica los estilos de branding din?micamente
   */
  private applyBrandingStyles(config: BrandingConfig): void {
    if (typeof document === 'undefined') {
      return;
    }

    const root = document.documentElement;
    
    // Aplicar variables CSS personalizadas
    root.style.setProperty('--primary-color', config.colors.primary);
    root.style.setProperty('--secondary-color', config.colors.secondary);
    root.style.setProperty('--accent-color', config.colors.accent);
    root.style.setProperty('--contrast-text-color', config.colors.contrastText);
    if (config.colors.rating) {
      root.style.setProperty('--rating-color', config.colors.rating);
    }
    root.style.setProperty('--background-color', config.colors.background);
    root.style.setProperty('--text-color', config.colors.text);
    root.style.setProperty('--background-dark', config.colors.backgroundDark);

    // Generar y aplicar colores de hover
    const primaryHover = this.generateHoverColor(config.colors.primary);
    const secondaryHover = this.generateHoverColor(config.colors.secondary);
    const accentHover = this.generateHoverColor(config.colors.accent);
    
    root.style.setProperty('--primary-hover', primaryHover);
    root.style.setProperty('--secondary-hover', secondaryHover);
    root.style.setProperty('--accent-hover', accentHover);

    // Generar y aplicar colores de alert
    const alertBg = this.generateAlertBackground(config.colors.primary);
    const alertBorder = this.generateAlertBorder(config.colors.primary);
    
    root.style.setProperty('--bs-alert-info-color', config.colors.primary);
    root.style.setProperty('--bs-alert-info-bg', alertBg);
    root.style.setProperty('--bs-alert-info-border-color', alertBorder);

    // Actualizar favicon
    this.updateFavicon(config.logos.favicon);
  }

  /**
   * Genera un color de fondo para alerts basado en el color primario
   */
  private generateAlertBackground(color: string): string {
    // Convertir hex a RGB
    const hex = color.replace('#', '');
    const r = parseInt(hex.substr(0, 2), 16);
    const g = parseInt(hex.substr(2, 2), 16);
    const b = parseInt(hex.substr(4, 2), 16);
    
    // Crear un color de fondo semi-transparente (10% opacidad)
    return `rgba(${r}, ${g}, ${b}, 0.1)`;
  }

  /**
   * Genera un color de borde para alerts basado en el color primario
   */
  private generateAlertBorder(color: string): string {
    // Convertir hex a RGB
    const hex = color.replace('#', '');
    const r = parseInt(hex.substr(0, 2), 16);
    const g = parseInt(hex.substr(2, 2), 16);
    const b = parseInt(hex.substr(4, 2), 16);
    
    // Crear un color de borde semi-transparente (20% opacidad)
    return `rgba(${r}, ${g}, ${b}, 0.2)`;
  }

  /**
   * Actualiza el favicon din?micamente
   */
  private updateFavicon(faviconPath: string): void {
    const link = document.querySelector("link[rel*='icon']") as HTMLLinkElement;
    if (link) {
      link.href = faviconPath;
    } else {
      const newLink = document.createElement('link');
      newLink.rel = 'icon';
      newLink.href = faviconPath;
      document.head.appendChild(newLink);
    }
  }

  /**
   * Obtiene la configuraci?n actual de branding
   */
  getBrandingConfig(): BrandingConfig | null {
    return this.brandingConfigSubject.value;
  }

  /**
   * Obtiene un valor espec?fico de la configuraci?n
   */
  getConfigValue<T>(key: string): T | null {
    const config = this.brandingConfigSubject.value;
    if (!config) return null;
    
    return key.split('.').reduce((obj: any, k: string) => obj?.[k], config as any) as T;
  }

  /**
   * Obtiene el color primario
   */
  getPrimaryColor(): string {
    return this.getConfigValue<string>('colors.primary') || '#667eea';
  }

  /**
   * Obtiene el logo del header
   */
  getHeaderLogo(): string {
    return this.getConfigValue<string>('logos.header') || 'assets/img/logo-Dx29.webp';
  }

  /**
   * Obtiene el logo del footer
   */
  getFooterLogo(): string {
    return this.getConfigValue<string>('logos.footer') || 'assets/img/Foundation29logo.webp';
  }

  /**
   * Verifica si debe mostrar el enlace de donaci?n
   */
  shouldShowDonateLink(): boolean {
    return this.getConfigValue<string>('links.donate') !== null;
  }

  /**
   * Verifica si debe mostrar el CTA de donaci?n en resultados (solo DxGPT y DxGPT EU)
   */
  shouldShowResultsDonate(): boolean {
    return this.isDonationTenant() && this.shouldShowDonateLink();
  }

  /**
   * Solo DxGPT y DxGPT EU piden donaciones. Se sabe por el tenant, sin esperar a que
   * cargue la configuración: en el resto (p. ej. SaludGPT) no debe verse ni un instante.
   */
  isDonationTenant(): boolean {
    const tenant = this.getCurrentTenant();
    return tenant === 'dxgpt' || tenant === 'dxeugpt';
  }

  /**
   * Obtiene el enlace de donaci?n
   */
  getDonateLink(): string | null {
    return this.getConfigValue<string>('links.donate');
  }

  /**
   * Enlace de donación indicando desde dónde se llega (results, export, permalink...).
   * Si el enlace es la página interna /donate, añade ?from= para poder medirlo.
   */
  getDonateUrl(from: string): string | null {
    const link = this.getDonateLink();
    if (!link) return null;
    return link.startsWith('/') ? `${link}?from=${encodeURIComponent(from)}` : link;
  }

  /**
   * Obtiene el texto de soporte
   */
  getSupportText(): string {
    return this.getConfigValue<string>('links.support') || 'Support';
  }

  /**
   * Obtiene el nombre de la aplicaci?n
   */
  getAppName(): string {
    return this.getConfigValue<string>('displayName') || 'DxGPT';
  }

  /**
   * Obtiene el gradiente de fondo para la p?gina About Us
   */
  getAboutUsGradient(): string {
    return this.getConfigValue<string>('backgrounds.aboutUs.gradient') || 
           'linear-gradient(135deg, #041d44 0%, #12243a 25%, #2a3a4a 50%, #3c4e5c 75%, #3e4b57 100%)';
  }

  /**
   * Obtiene el overlay de fondo para la p?gina About Us
   */
  getAboutUsOverlay(): string {
    return this.getConfigValue<string>('backgrounds.aboutUs.overlay') || 
           'linear-gradient(45deg, rgba(52, 152, 219, 0.1) 0%, transparent 50%, rgba(41, 128, 185, 0.08) 100%)';
  }

  /**
   * Verifica si est? en modo europeo (EU)
   */
  isEuMode(): boolean {
    return this.getConfigValue<boolean>('euMode') === true;
  }

  /**
   * Resolves with the tenant config once loaded, or null if it does not load in time
   * (callers must keep working without it).
   */
  whenLoaded(timeoutMs = 3000): Promise<BrandingConfig | null> {
    return firstValueFrom(
      this.brandingConfig$.pipe(
        filter((config): config is BrandingConfig => config !== null),
        timeout(timeoutMs),
        catchError(() => of(null))
      )
    );
  }
} 