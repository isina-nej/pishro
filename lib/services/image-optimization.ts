import { detectImageType } from "@/lib/upload-validation";

type SharpFactory = (typeof import("sharp"))["default"];

/** sharp's prebuilt linux-x64 binary requires x86-64-v2 (SSE4.2). Some VPS
 * CPUs report only the v1 baseline (e.g. "QEMU Virtual CPU"), where the module
 * throws "Unsupported CPU" and the wasm fallback has no SIMD either. Uploads
 * must keep working there, so sharp is loaded lazily and stays optional:
 * without it the original bytes are stored untouched.
 */
let sharpModule: Promise<SharpFactory | null> | null = null;

async function loadSharp(): Promise<SharpFactory | null> {
  try {
    const mod = (await import("sharp")) as unknown as SharpFactory | { default: SharpFactory };
    return typeof mod === "function" ? mod : mod.default ?? null;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[image-optimization] sharp unavailable, storing original upload:", message);
    return null;
  }
}

function getSharp(): Promise<SharpFactory | null> {
  if (!sharpModule) sharpModule = loadSharp();
  return sharpModule;
}

/** Compress verified raster uploads, preserving originals when already smaller.
 * Existing stored objects and their URLs are never changed.
 * Returns null when the image cannot be re-encoded on this host, so callers
 * fall back to storing the original upload.
 */
export async function optimizePublicImage(
  buffer: Buffer,
  { maxWidth = 1920, maxHeight = 1920, quality = 80 }: {
    maxWidth?: number;
    maxHeight?: number;
    quality?: number;
  } = {}
): Promise<{
  buffer: Buffer;
  ext: "jpg" | "png" | "webp";
  mime: string;
  width: number;
  height: number;
} | null> {
  const detected = detectImageType(buffer);
  if (!detected) throw new Error("Invalid JPEG, PNG or WebP image");

  const sharp = await getSharp();
  if (!sharp) return null;

  const metadata = await sharp(buffer, { failOn: "error", limitInputPixels: 40_000_000 }).metadata();
  if (!metadata.width || !metadata.height) throw new Error("Cannot read image dimensions");
  const swapped = [5, 6, 7, 8].includes(metadata.orientation || 1);
  const original = {
    buffer, ext: detected.ext, mime: detected.mime,
    width: swapped ? metadata.height : metadata.width,
    height: swapped ? metadata.width : metadata.height,
  };
  // Animated WebP must not lose its frames.
  if ((metadata.pages || 1) > 1) return original;
  const { data, info } = await sharp(buffer, { failOn: "error", limitInputPixels: 40_000_000 })
    .rotate()
    .resize({ width: maxWidth, height: maxHeight, fit: "inside", withoutEnlargement: true })
    .webp({ quality, effort: 4 })
    .toBuffer({ resolveWithObject: true });
  if (data.length >= buffer.length) return original;
  return { buffer: data, ext: "webp" as const, mime: "image/webp", width: info.width, height: info.height };
}
