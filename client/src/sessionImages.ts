import { api } from './api';

// Sending an image into a CLI session (PM-54). Phones have no Alt+V (the CLIs read the
// computer's clipboard there), so the image travels as a file: picked, pasted or dropped in the
// browser, uploaded to ProjectManager's data folder, and its path pasted into the session, which
// Claude Code and Codex attach as an image.

/**
 * Image files on a paste or drop (PM-130): from `files`, or from `items` when that's all there
 * is (iPhone Safari often puts a pasted image only in `items`).
 */
export function droppedFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = [...data.files];
  if (files.length) return files;
  return [...data.items]
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((f): f is File => !!f);
}

/** An image by its type, or by its name when the type is missing (iOS sometimes sends none). */
export const isImageFile = (f: File) =>
  f.type.startsWith('image/') || (!f.type && /\.(png|jpe?g|gif|webp|heic|heif)$/i.test(f.name));

const SENDABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** Larger photos are re-encoded: smaller uploads over Wi-Fi, and CLIs downscale anyway. */
const KEEP_BYTES = 1024 * 1024;
/** Server cap (server/attachments.ts): fallback when re-encoding a sendable photo fails on mobile. */
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_EDGE = 2000;
const DECODE_TIMEOUT_MS = 20_000;
const ENCODE_TIMEOUT_MS = 15_000;
const BITMAP_TIMEOUT_MS = 15_000;
const READ_STALL_MS = 30_000;

function abortError(): Error {
  const err = new Error('Upload cancelled');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function base64(blob: Blob, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const reader = new FileReader();
    const onAbort = () => {
      try {
        reader.abort();
      } catch {
        /* ignore */
      }
      reject(abortError());
    };
    // A photo iOS still has to fetch from iCloud can leave the read waiting for ever: give up when
    // no bytes have arrived for a while, so the image fails with a Retry instead of spinning.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          reader.abort();
        } catch {
          /* ignore */
        }
        cleanup();
        reject(new Error('Timed out reading the image; try again'));
      }, READ_STALL_MS);
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    reader.onprogress = arm;
    arm();
    reader.onload = () => {
      cleanup();
      resolve(String(reader.result).split(',')[1] ?? '');
    };
    reader.onerror = () => {
      cleanup();
      reject(new Error('Could not read the image'));
    };
    reader.onabort = () => {
      cleanup();
      reject(abortError());
    };
    reader.readAsDataURL(blob);
  });
}

type DecodedSource = {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
};

/** Decodes via <img> when createImageBitmap is unavailable or fails (e.g. HEIC on iOS Safari). */
function decodeWithImageElement(file: File, signal?: AbortSignal): Promise<DecodedSource> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      img.onload = null;
      img.onerror = null;
      fn();
    };
    const onAbort = () =>
      finish(() => {
        URL.revokeObjectURL(url);
        reject(abortError());
      });
    const timer = setTimeout(
      () =>
        finish(() => {
          URL.revokeObjectURL(url);
          reject(new Error('Timed out reading the image'));
        }),
      DECODE_TIMEOUT_MS,
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    img.onload = () =>
      finish(() => {
        if (!img.naturalWidth || !img.naturalHeight) {
          URL.revokeObjectURL(url);
          reject(new Error('This image format can’t be read here; try a PNG or JPEG'));
          return;
        }
        resolve({
          source: img,
          width: img.naturalWidth,
          height: img.naturalHeight,
          close: () => URL.revokeObjectURL(url),
        });
      });
    img.onerror = () =>
      finish(() => {
        URL.revokeObjectURL(url);
        reject(new Error('This image format can’t be read here; try a PNG or JPEG'));
      });
    img.src = url;
  });
}

async function decodeImage(file: File, signal?: AbortSignal): Promise<DecodedSource> {
  if (signal?.aborted) throw abortError();
  if (typeof createImageBitmap === 'function') {
    try {
      // createImageBitmap can hang on iOS (HEIC, large photos) rather than reject: after a while
      // fall through to the <img> path below, which has its own limit.
      const bitmap = await new Promise<ImageBitmap>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out decoding the image')),
          BITMAP_TIMEOUT_MS,
        );
        createImageBitmap(file).then(
          (b) => {
            clearTimeout(timer);
            resolve(b);
          },
          (e: unknown) => {
            clearTimeout(timer);
            reject(e instanceof Error ? e : new Error('Could not decode the image'));
          },
        );
      });
      if (signal?.aborted) {
        bitmap.close();
        throw abortError();
      }
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch (e) {
      if (isAbortError(e)) throw e;
      // Fall through to <img> decoding: iOS Safari decodes HEIC and large photos there even when
      // createImageBitmap rejects.
    }
  }
  return decodeWithImageElement(file, signal);
}

/** Encodes a canvas to JPEG base64, falling back to toDataURL if toBlob hangs or returns null. */
async function canvasToJpegBase64(
  canvas: HTMLCanvasElement,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw abortError();
  const blob = await new Promise<Blob | null>((resolve) => {
    let settled = false;
    const done = (b: Blob | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(b);
    };
    const timer = setTimeout(() => done(null), ENCODE_TIMEOUT_MS);
    try {
      canvas.toBlob((b) => done(b), 'image/jpeg', 0.85);
    } catch {
      done(null);
    }
  });
  if (signal?.aborted) throw abortError();
  if (blob) return base64(blob, signal);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
  const comma = dataUrl.indexOf(',');
  if (comma < 0 || comma === dataUrl.length - 1) throw new Error('Could not encode the image');
  return dataUrl.slice(comma + 1);
}

/** The image as the upload API takes it: as is when small and a common type, else a JPEG. */
export async function prepareImage(
  file: File,
  signal?: AbortSignal,
): Promise<{ name: string; type: string; data: string }> {
  // Guard against callers passing prepareImage straight to Array.prototype.map (2nd arg = index).
  const activeSignal =
    signal && typeof signal === 'object' && typeof signal.addEventListener === 'function'
      ? signal
      : undefined;
  if (activeSignal?.aborted) throw abortError();
  // iOS sometimes hands over a photo with no type: go by its name then (PM-130), so a normal
  // JPEG or PNG is sent as is rather than re-encoded.
  const byName: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
  };
  const type = file.type || byName[/\.([a-z]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? ''] || '';
  if (SENDABLE.has(type) && file.size <= KEEP_BYTES) {
    return { name: file.name || 'image', type, data: await base64(file, activeSignal) };
  }
  // Phone photos (often several MB, sometimes HEIC): scale the long edge to 2000px as JPEG.
  try {
    const decoded = await decodeImage(file, activeSignal);
    const canvas = document.createElement('canvas');
    try {
      const scale = Math.min(1, MAX_EDGE / Math.max(decoded.width, decoded.height));
      canvas.width = Math.max(1, Math.round(decoded.width * scale));
      canvas.height = Math.max(1, Math.round(decoded.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Could not prepare the image canvas');
      ctx.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
      const data = await canvasToJpegBase64(canvas, activeSignal);
      const name = (file.name || 'photo').replace(/\.[^.]*$/, '') + '.jpg';
      return { name, type: 'image/jpeg', data };
    } finally {
      decoded.close();
      // Release iOS Safari's canvas backing store immediately so several photos don't hit its cap.
      canvas.width = 0;
      canvas.height = 0;
    }
  } catch (e) {
    if (isAbortError(e)) throw e;
    // If re-encoding failed on a phone (e.g. canvas memory limit) but the original file is already
    // a server-accepted format under 8 MB, upload it as is rather than failing.
    if (SENDABLE.has(type) && file.size <= MAX_UPLOAD_BYTES) {
      return { name: file.name || 'image', type, data: await base64(file, activeSignal) };
    }
    throw e;
  }
}

/**
 * The image on this device's clipboard, read by the browser (Alt+V away from the computer).
 * 'none' when the clipboard holds no image, 'unavailable' when the browser cannot read it here
 * (plain-http LAN pages are not a secure context, or the permission was refused).
 */
export async function clipboardImage(): Promise<File | 'none' | 'unavailable'> {
  if (!navigator.clipboard?.read) return 'unavailable';
  try {
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find((t) => t.startsWith('image/'));
      if (!type) continue;
      const blob = await item.getType(type);
      return new File([blob], `image.${type.slice(6).replace('jpeg', 'jpg')}`, { type });
    }
    return 'none';
  } catch {
    return 'unavailable';
  }
}

/**
 * Where a pane's pastes go. The chat view also takes picked images itself (`addImages`), so the
 * pane's image button shows them in the composer at once instead of uploading first (PM-301).
 */
export type PasteTarget = ((text: string) => void) & { addImages?: (files: File[]) => void };

/**
 * Uploads an image for a session and pastes its path into the terminal (as a paste, so a CLI
 * that asked for bracketed paste sees one, which is how they recognise an image path).
 */
export async function sendImageToSession(
  sessionId: number,
  file: File,
  paste: ((text: string) => void) | null,
): Promise<void> {
  const { path } = await api.uploadSessionImage(sessionId, await prepareImage(file));
  if (paste) paste(path);
  else await api.sendSessionInput(sessionId, path);
}
