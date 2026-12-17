// Las respuestas del modelo se muestran con [innerHTML]. El sanitizador de Angular quita scripts y
// eventos, pero deja <img src="https://…">, <video>, <audio>, <source> y atributos como background
// o poster: el navegador los pide al pintar la respuesta, y una URL inyectada (por ejemplo desde una
// fuente web) podría llevarse datos del caso. Ninguna respuesta usa imágenes, así que se quitan.
const MEDIA_TAGS = 'img, picture, source, video, audio, track, image, object, embed';
const URL_ATTRS = ['src', 'srcset', 'background', 'poster', 'lowsrc', 'dynsrc'];

export function stripRemoteMedia(html: string): string {
  if (!html || typeof html !== 'string' || !/<[a-z]/i.test(html)) return html;
  if (typeof document === 'undefined') {
    // Sin DOM (prerender): se quitan las etiquetas multimedia sin interpretar el resto
    return html.replace(/<\/?(?:img|picture|source|video|audio|track|image|object|embed)\b[^>]*>/gi, '');
  }
  // <template> no carga nada de lo que contiene mientras se limpia
  const template = document.createElement('template');
  template.innerHTML = html;
  template.content.querySelectorAll(MEDIA_TAGS).forEach((el) => el.remove());
  template.content.querySelectorAll('*').forEach((el) => {
    for (const attr of URL_ATTRS) {
      if (el.hasAttribute(attr)) el.removeAttribute(attr);
    }
  });
  return template.innerHTML;
}
