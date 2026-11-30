// Las URLs de entrada pueden traer el caso o datos del paciente: foundation29.org abre DxGPT con
// ?medicalText=<caso> y una historia clínica lo hace con ?codpaciente=, ?numerohc=, ?episodio=…
// Para la telemetría se conserva el nombre de cada parámetro y se tapa su valor, salvo los de
// campañas (utm_*, gclid), el idioma y los que dicen desde qué centro y servicio se usa, que no
// son del paciente ni del profesional.
const KEPT_URL_PARAMS = /^(utm_[a-z_]+|gclid|lang|centro|ambito|especialidad|servicio|turno)$/i;
const REDACTED = '[redacted]';

/**
 * Tapa los valores de una cadena de parámetros ("a=1&b=2"), de query o de fragmento.
 */
export function redactParamString(params: string): string {
  if (!params || params.indexOf('=') < 0) return params;
  return params.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq < 0 || eq === pair.length - 1) return pair;
    let key = pair.slice(0, eq);
    try {
      key = decodeURIComponent(key.replace(/\+/g, ' '));
    } catch {
      // Clave mal codificada: no se reconoce y se tapa su valor
    }
    return KEPT_URL_PARAMS.test(key) ? pair : `${pair.slice(0, eq)}=${REDACTED}`;
  }).join('&');
}

/**
 * Tapa los valores de los parámetros de query y de fragmento de una URL, absoluta o relativa.
 * Un fragmento sin "=" (un ancla) se deja igual.
 */
export function redactUrlParams(url: string): string {
  if (!url || (url.indexOf('?') < 0 && url.indexOf('#') < 0)) return url;
  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hash = hashIndex >= 0 ? url.slice(hashIndex + 1) : null;
  const queryIndex = beforeHash.indexOf('?');
  let result = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  if (queryIndex >= 0) result += `?${redactParamString(beforeHash.slice(queryIndex + 1))}`;
  if (hash !== null) result += `#${redactParamString(hash)}`;
  return result;
}
