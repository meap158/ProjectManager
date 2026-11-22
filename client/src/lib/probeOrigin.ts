/** The reserved path the server answers with a 1x1 image (server/previewOrigin.ts PROBE_PATH). */
export const PROBE_PATH = '/__pm/probe.gif';

/**
 * Whether this browser can reach a native preview origin: loads the server's own probe image from
 * it. A network that blocks the alternate port, or a tunnel that dropped it, never answers with the
 * image (the main app does not serve that path), so the caller shows the stream instead.
 */
export function probeOrigin(origin: string, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    img.onload = () => finish(true);
    img.onerror = () => finish(false);
    img.src = `${origin}${PROBE_PATH}?t=${Date.now()}`;
  });
}
