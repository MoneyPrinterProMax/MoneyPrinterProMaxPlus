const rawApiPort = String(import.meta.env.VITE_STUDIO_API_PORT ?? "23262").trim();
const parsedPort = Number.parseInt(rawApiPort, 10);
const rawApiBaseUrl = String(import.meta.env.VITE_STUDIO_API_BASE_URL ?? "").trim();

export const STUDIO_ENV = {
  apiPort:
    Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 23262,
  apiBaseUrl: rawApiBaseUrl,
} as const;
