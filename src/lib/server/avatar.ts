import sharp from 'sharp';
import { withImageProcessSlot } from './ticket';

export async function avatarImage(input: Buffer, mime: string, crop: { x: number; y: number; size: number }) {
  if (input.length > 5 * 1024 * 1024) throw new Error('FILE_TOO_LARGE');
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) throw new Error('FILE_INVALID');
  if (![crop.x, crop.y, crop.size].every(Number.isFinite) || crop.x < 0 || crop.y < 0 || crop.size <= 0 || crop.x > 1 || crop.y > 1 || crop.size > 1) {
    throw new Error('FILE_INVALID');
  }
  try {
    const metadata = await sharp(input, { limitInputPixels: 20_000_000 }).metadata();
    if (!metadata.format || !['png', 'jpeg', 'webp'].includes(metadata.format) || (metadata.pages ?? 1) > 1) {
      throw new Error('FILE_INVALID');
    }
    if (mime !== ({ png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as Record<string, string>)[metadata.format]) {
      throw new Error('FILE_INVALID');
    }
    const swap = (metadata.orientation ?? 1) >= 5 && (metadata.orientation ?? 1) <= 8;
    const rawW = metadata.width ?? 0;
    const rawH = metadata.height ?? 0;
    const width = swap ? rawH : rawW;
    const height = swap ? rawW : rawH;
    const minSide = Math.min(width, height);
    const rawLeft = crop.x * width;
    const rawTop = crop.y * height;
    const rawSize = crop.size * minSide;
    if (width <= 0 || height <= 0 || rawLeft < -1 || rawTop < -1 || rawLeft + rawSize > width + 1 || rawTop + rawSize > height + 1) {
      throw new Error('FILE_INVALID');
    }
    const size = Math.min(minSide, Math.round(rawSize));
    const left = Math.max(0, Math.min(width - size, Math.round(rawLeft)));
    const top = Math.max(0, Math.min(height - size, Math.round(rawTop)));
    if (size < 16 || left < 0 || top < 0 || left + size > width || top + size > height) {
      throw new Error('FILE_INVALID');
    }
    return await withImageProcessSlot(() =>
      sharp(input, { limitInputPixels: 20_000_000 })
        .rotate()
        .extract({ left, top, width: size, height: size })
        .resize(256, 256)
        .webp({ quality: 85 })
        .toBuffer(),
    );
  } catch {
    throw new Error('FILE_INVALID');
  }
}
