const INLINE_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
]);

/** Raster images, PDF, and plain text may render inline. HTML and SVG stay downloads. */
export function safeContentHeaders(mime: string | null | undefined, filename: string) {
  const raw = (mime || '').split(';')[0].trim().toLowerCase();
  const inline = INLINE_MIME.has(raw);
  const contentType = inline
    ? raw === 'image/jpg'
      ? 'image/jpeg'
      : raw
    : 'application/octet-stream';
  const safeName = (filename || 'file')
    .replace(/["\r\n]/g, '')
    .replace(/[^\w.\- ()[\]]+/g, '_')
    .slice(0, 180);
  return {
    contentType,
    disposition: `${inline ? 'inline' : 'attachment'}; filename="${safeName || 'file'}"`,
  };
}
