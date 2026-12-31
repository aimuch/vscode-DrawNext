const LATEST_RELEASE_URL = 'https://github.com/jgraph/drawio/releases/latest';

/**
 * draw.io stopped publishing `draw.war` with 33.0.3. The source archive of every release tag
 * contains the same built web app under `src/main/webapp`, which the archive reader locates.
 */
export async function resolveLatestPack(signal: AbortSignal): Promise<{ url: string; version: string }> {
  const resp = await fetch(LATEST_RELEASE_URL, { method: 'HEAD', signal });
  const version = /\/releases\/tag\/v(\d+(?:\.\d+)+)$/.exec(resp.url)?.[1];
  if (!resp.ok || !version) {
    throw new Error(`HTTP ${resp.status} ${resp.statusText}`.trim());
  }
  return { url: `https://github.com/jgraph/drawio/archive/refs/tags/v${version}.zip`, version };
}

/** Compares dotted version numbers part by part. */
export function isNewerVersion(candidate: string, installed: string): boolean {
  const a = candidate.split('.').map(Number);
  const b = installed.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff > 0;
    }
  }
  return false;
}
