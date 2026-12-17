const DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3100',
  'http://127.0.0.1:3100',
];

export function getAllowedOrigins(): string[] {
  const production = process.env.NODE_ENV === 'production';
  return [
    'https://task-manager-fe-lyart.vercel.app',
    'https://workspace.amscorp.id',
    'https://cloud.amscorp.id',
    ...(production ? [] : DEV_ORIGINS),
    process.env.FRONTEND_URL,
    process.env.CLOUD_FRONTEND_URL,
  ].filter(Boolean) as string[];
}

function isDevNetworkOrigin(origin: string): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname;
    if (host === 'localhost' || host === '127.0.0.1') return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  } catch {
    return false;
  }
  return false;
}

export function isOriginAllowed(origin?: string | null): boolean {
  // Non-browser / same-origin proxy may omit Origin — allow.
  if (!origin) return true;
  if (getAllowedOrigins().includes(origin)) return true;
  return isDevNetworkOrigin(origin);
}
