import { isIP } from 'node:net';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// Common second-level generic labels under 2-letter ccTLDs (e.g. co.uk, com.au)
// so unrelated domains sharing only a public suffix never receive a cookie Domain.
const PUBLIC_SECOND_LEVEL_LABELS = new Set([
  'co',
  'com',
  'org',
  'net',
  'edu',
  'gov',
  'ac',
  'mil',
  'nom',
  'sch',
]);

function isLocalOrIpHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.+$/, '');
  const unbracketed =
    normalized.startsWith('[') && normalized.endsWith(']')
      ? normalized.slice(1, -1)
      : normalized;
  return (
    !normalized ||
    LOCAL_HOSTS.has(normalized) ||
    normalized.endsWith('.localhost') ||
    isIP(unbracketed) !== 0
  );
}

function parseHostname(rawUrl: string | undefined): string | undefined {
  if (!rawUrl || rawUrl.trim() === '') {
    return undefined;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.hostname.toLowerCase().replace(/\.+$/, '') || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Derives a shared cookie Domain covering both FRONTEND_URL and API_PUBLIC_URL
 * when they live on different hosts under a common registrable domain
 * (e.g. https://example.com + https://api.example.com -> "example.com").
 *
 * Returns undefined (omitting the Domain attribute for host-only cookies) on:
 * - localhost / *.localhost / loopback / IP addresses
 * - identical frontend and API hostnames (same-origin ingress)
 * - missing/invalid URLs or unrelated domains sharing only a TLD / public suffix
 */
export function resolveCookieDomain(
  frontendUrlEnv: string | undefined = process.env.FRONTEND_URL,
  apiPublicUrlEnv: string | undefined = process.env.API_PUBLIC_URL,
): string | undefined {
  const frontendHost = parseHostname(frontendUrlEnv);
  const apiHost = parseHostname(apiPublicUrlEnv);

  if (!frontendHost || !apiHost) {
    return undefined;
  }

  if (isLocalOrIpHost(frontendHost) || isLocalOrIpHost(apiHost)) {
    return undefined;
  }

  if (frontendHost === apiHost) {
    return undefined;
  }

  const frontendLabels = frontendHost.split('.');
  const apiLabels = apiHost.split('.');
  const sharedLabels: string[] = [];

  let i = frontendLabels.length - 1;
  let j = apiLabels.length - 1;
  while (i >= 0 && j >= 0 && frontendLabels[i] === apiLabels[j]) {
    sharedLabels.unshift(frontendLabels[i]);
    i--;
    j--;
  }

  if (sharedLabels.length < 2) {
    return undefined;
  }

  if (
    sharedLabels.length === 2 &&
    PUBLIC_SECOND_LEVEL_LABELS.has(sharedLabels[0]) &&
    /^[a-z]{2}$/.test(sharedLabels[1])
  ) {
    return undefined;
  }

  return sharedLabels.join('.');
}
