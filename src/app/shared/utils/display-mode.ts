// Cómo se ha abierto la página: 'standalone' desde la app instalada (icono en la pantalla de
// inicio, pantalla completa) o 'browser' en una pestaña normal. navigator.standalone es el
// equivalente antiguo de Safari en iPhone.
export type DisplayMode = 'standalone' | 'browser';

export function getDisplayMode(win: Window | null | undefined): DisplayMode {
    if (!win) return 'browser';
    const standalone = (typeof win.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)').matches)
        || (win.navigator as any)?.standalone === true;
    return standalone ? 'standalone' : 'browser';
}
