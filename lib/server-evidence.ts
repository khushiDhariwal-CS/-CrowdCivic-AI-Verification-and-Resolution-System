import sharp from 'sharp';

const MIME: Record<string, string> = {jpeg:'image/jpeg',png:'image/png',webp:'image/webp'};
/** Strictly decode image bytes, reject oversized/unsupported/malformed decompression inputs. */
export async function validateEvidenceImage(value: unknown, declaredMime?: unknown, maxBytes = 2 * 1024 * 1024) {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(maxBytes * 4 / 3) + 40) throw new Error('Invalid or oversized photo.');
  const data = /^data:(image\/(?:jpeg|png|webp));base64,(.*)$/.exec(value);
  const encoded = data ? data[2] : value;
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Invalid base64 photo.');
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > maxBytes || bytes.toString('base64') !== encoded) throw new Error('Invalid or oversized photo.');
  const image = sharp(bytes, {limitInputPixels: 12_000_000, failOn:'error'});
  const info = await image.metadata();
  const mime = MIME[info.format || ''];
  if (!mime || !info.width || !info.height || info.width < 16 || info.height < 16 || (info.pages || 1) !== 1 || (data && data[1] !== mime) || (declaredMime && declaredMime !== mime)) throw new Error('Unsupported or mismatched photo format.');
  await image.stats(); // verify actual decodable pixel data, not just the header
  return {bytes, mime, width:info.width, height:info.height};
}
