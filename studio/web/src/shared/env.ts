const rawApiBaseUrl = String(import.meta.env.VITE_STUDIO_API_BASE_URL ?? "").trim();

export const STUDIO_ENV = {
  apiBaseUrl: rawApiBaseUrl,
} as const;
