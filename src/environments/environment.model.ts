// Shape of every environment*.ts file. The real files are gitignored:
// keep this interface and the *.sample files in sync when adding a key.

export interface Environment {
  production: boolean;
  /** Server URL: 'http://<direction>:<port>' */
  api: string;
  /** Tenant identifier (DxGPT, Salud GPT...) */
  tenantId: string;
  /** Application Insights instrumentation key */
  INSTRUMENTATION_KEY: string;
  /** Hotjar ID */
  hotjarSiteId: string | number;
}
