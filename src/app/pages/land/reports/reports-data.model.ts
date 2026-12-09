// Forma de los datos de /reports. Los genera cada mes reports_json.py a partir de los
// recuentos del servidor (blobs), los top de enfermedades y síntomas, GA4 (visitas) y Mongo
// (votos y valoración). Solo contiene totales.

export interface ReportsMonth {
  /** Mes, AAAA-MM. */
  m: string;
  /** Diagnósticos contados en el servidor ese mes. */
  d: number;
  /** Verdadero si ese mes el recuento incluía también las preguntas sobre una enfermedad (hasta oct. 2023). */
  q?: boolean;
}

export interface ReportsTopItem {
  name: string;
  count: number;
}

export interface ReportsCountry {
  /** Código ISO 3166-1 alfa-2. */
  code: string;
  /** Parte de los diagnósticos (0–1). */
  share: number;
}

export interface ReportsData {
  generatedAt: string;
  firstMonth: string;
  lastMonth: string;
  totals: {
    diagnoses: number;
    visits: number | null;
    lastMonthDiagnoses: number;
    lastMonthUsers: number | null;
  };
  feedback: {
    votes: number;
    positivePct: number | null;
    rating: number | null;
    ratings: number | null;
    source: string;
  } | null;
  monthly: ReportsMonth[];
  topPeriod: { from: string; to: string };
  topDiseases: ReportsTopItem[];
  topSymptoms: ReportsTopItem[];
  countries: {
    /** 'server' (muestra de blobs, desde oct. 2026) o 'ga4'. */
    source: string;
    /** Países y territorios con algún diagnóstico en GA4 desde dic. 2022. */
    count: number;
    /** Meses del reparto, AAAA-MM. */
    from: string;
    to: string;
    items: ReportsCountry[];
    /** Mes desde el que cuentan los niveles del mapa, AAAA-MM. */
    levelsFrom?: string;
    /**
     * Nivel de uso por país (ISO alfa-2) para el mapa, según las búsquedas en GA4 desde levelsFrom:
     * 1 = de 1 a 99, 2 = 100 o más, 3 = 1.000 o más, 4 = 10.000 o más, 5 = 100.000 o más.
     * GA4 no ve a todos los usuarios, así que cada nivel es un mínimo.
     */
    levels?: Record<string, number>;
  } | null;
}
