import { BadRequestException } from '@nestjs/common';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2MB

export type SniffedImage = { mime: string; ext: string };

export function sniffImage(buffer: Buffer): SniffedImage | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buffer.length >= 6) {
    const gif = buffer.subarray(0, 6).toString('ascii');
    if (gif === 'GIF87a' || gif === 'GIF89a') return { mime: 'image/gif', ext: 'gif' };
  }
  if (buffer.length >= 14 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return { mime: 'image/bmp', ext: 'bmp' };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  if (isAvif(buffer)) return { mime: 'image/avif', ext: 'avif' };
  return null;
}

function isAvif(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  if (buffer.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
  const size = buffer.readUInt32BE(0);
  const end = Math.min(buffer.length, size >= 16 && size <= 256 ? size : 32);
  const brands = buffer.subarray(8, end).toString('ascii');
  return brands.includes('avif') || brands.includes('avis');
}

export function assertImageFile(file?: Express.Multer.File): SniffedImage {
  if (!file?.buffer?.length) throw new BadRequestException('File wajib diunggah');
  if (file.size > MAX_IMAGE_BYTES || file.buffer.length > MAX_IMAGE_BYTES) {
    throw new BadRequestException('Maksimum ukuran gambar 2MB');
  }
  const image = sniffImage(file.buffer);
  if (!image) throw new BadRequestException('Tipe file tidak diizinkan');
  return image;
}

export function safePathname(filename: string, ticketId?: string | null): string {
  const base = (filename || 'upload.bin').replace(/[^\w.-]+/g, '_');
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const prefix = ticketId
    ? `tickets/${ticketId}/${yyyy}-${mm}-${dd}/`
    : `tickets/${yyyy}-${mm}-${dd}/`;
  return `${prefix}${base}`;
}

export function getOriginalName(f?: Express.Multer.File | null): string {
  const name = f?.originalname;
  return typeof name === 'string' && name.trim() ? name : 'file';
}

export function safeUserPhotoPath(filename: string, nik: string): string {
  const base = (filename || 'avatar.jpg').replace(/[^\w.-]+/g, '_');
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `users/${nik}/${yyyy}-${mm}-${dd}/${Date.now()}_${base}`;
}
