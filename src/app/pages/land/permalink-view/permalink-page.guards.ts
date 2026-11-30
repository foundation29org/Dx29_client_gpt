import { inject, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { CanActivateFn, CanDeactivateFn, Router } from '@angular/router';

// /result/<id> se abre siempre como documento aparte, con carga completa al entrar y al salir.
// AnalyticsService no carga GA ni Google Ads en un documento abierto en /result/, para que el id,
// que basta para abrir el informe, no llegue a Google. Entrar desde la app con GA ya cargado
// llevaría el id a GA; salir sin recargar dejaría el resto de la visita sin GA ni conversiones.

export const reloadIntoPermalink: CanActivateFn = (_route, state) => {
  if (!isPlatformBrowser(inject(PLATFORM_ID)) || !inject(Router).navigated) {
    return true;
  }
  window.location.assign(state.url);
  return false;
};

export const reloadOutOfPermalink: CanDeactivateFn<unknown> = (_component, _route, _state, nextState) => {
  if (!isPlatformBrowser(inject(PLATFORM_ID)) || !nextState) {
    return true;
  }
  window.location.assign(nextState.url);
  return false;
};
