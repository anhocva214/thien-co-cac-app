// Value provided by vitest.global-setup.ts (local test PostgreSQL URL).
declare module "vitest" {
  export interface ProvidedContext {
    pgUrl: string;
  }
}
export {};
