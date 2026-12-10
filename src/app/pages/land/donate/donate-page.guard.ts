import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { BrandingService } from 'app/shared/services/branding.service';

// La página de donar solo existe en DxGPT y DxGPT EU. En el resto de tenants (p. ej. SaludGPT)
// la ruta lleva a la portada sin llegar a pintar nada ni registrar la visita.
export const donationTenantOnly: CanActivateFn = () =>
  inject(BrandingService).isDonationTenant() || inject(Router).parseUrl('/');
