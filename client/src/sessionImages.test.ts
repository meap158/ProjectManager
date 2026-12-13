// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { clipboardImage, isAbortError, prepareImage } from './sessionImages';

const original = navigator.clipboard;
const originalCreateImageBitmap = globalThis.createImageBitmap;
afterEach(() => {
  Object.defineProperty(navigator, 'clipboard', { value: original, configurable: true });
  globalThis.createImageBitmap = originalCreateImageBitmap;
  vi.restoreAllMocks();
});
const clipboard = (read?: () => Promise<unknown>) =>
  Object.defineProperty(navigator, 'clipboard', {
    value: read ? { read } : {},
    configurable: true,
  });

it('reads the image on this device’s clipboard (Alt+V away from the computer)', async () => {
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
  clipboard(async () => [
    { types: ['text/plain'], getType: vi.fn() },
    { types: ['text/html', 'image/jpeg'], getType: async () => blob },
  ]);
  const file = await clipboardImage();
  expect(file).toBeInstanceOf(File);
  expect((file as File).name).toBe('image.jpg');
  expect((file as File).type).toBe('image/jpeg');
});

it('tells no image apart from a clipboard the browser cannot read', async () => {
  clipboard(async () => [{ types: ['text/plain'], getType: vi.fn() }]);
  expect(await clipboardImage()).toBe('none');
  clipboard(() => Promise.reject(new DOMException('Denied', 'NotAllowedError')));
  expect(await clipboardImage()).toBe('unavailable');
  clipboard(); // Plain-http LAN pages have no clipboard.read.
  expect(await clipboardImage()).toBe('unavailable');
});

it('falls back to sending a large sendable photo as is when canvas re-encoding fails on mobile', async () => {
  globalThis.createImageBitmap = vi.fn().mockRejectedValue(new Error('decode failed'));
  URL.createObjectURL = vi.fn(() => 'blob:big');
  URL.revokeObjectURL = vi.fn();
  const OriginalImage = globalThis.Image;
  class FailingImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_v: string) {
      queueMicrotask(() => this.onerror?.());
    }
  }
  globalThis.Image = FailingImage as unknown as typeof Image;
  try {
    const big = new File([new Uint8Array(3 * 1024 * 1024)], 'IMG_0001.PNG', { type: '' });
    const prepared = await prepareImage(big);
    expect(prepared.type).toBe('image/png');
    expect(prepared.name).toBe('IMG_0001.PNG');
    expect(prepared.data.length).toBeGreaterThan(0);
  } finally {
    globalThis.Image = OriginalImage;
  }
});

it('falls back to canvas.toDataURL when canvas.toBlob returns null', async () => {
  const close = vi.fn();
  globalThis.createImageBitmap = vi.fn().mockResolvedValue({ width: 100, height: 50, close });
  const drawImage = vi.fn();
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ({ drawImage })),
    toBlob: vi.fn((cb: (b: Blob | null) => void) => cb(null)),
    toDataURL: vi.fn(() => 'data:image/jpeg;base64,QUJD'),
  };
  const origCreateElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
    tag === 'canvas' ? (canvas as unknown as HTMLCanvasElement) : origCreateElement(tag),
  );
  const heic = new File([new Uint8Array([1, 2, 3])], 'photo.heic', { type: 'image/heic' });
  const prepared = await prepareImage(heic);
  expect(prepared).toEqual({ name: 'photo.jpg', type: 'image/jpeg', data: 'QUJD' });
  expect(close).toHaveBeenCalledTimes(1);
  expect(canvas.width).toBe(0);
  expect(canvas.height).toBe(0);
});

it('rejects immediately with AbortError when cancelled via AbortSignal', async () => {
  const controller = new AbortController();
  controller.abort();
  const file = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' });
  await expect(prepareImage(file, controller.signal)).rejects.toSatisfy(isAbortError);
});
