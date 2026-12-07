/** Uploaded marketing images are stored with the banner in MongoDB, not on the ephemeral dyno. */
export const MAX_BANNER_IMAGE_BYTES = 3 * 1024 * 1024;
export type BannerImageFile = { buffer: Buffer; mimetype?: string };
export function bannerImageMime(bytes: Buffer): string | null {
  if (bytes.length < 12 || bytes.length > MAX_BANNER_IMAGE_BYTES) return null;
  if (bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && bytes.toString('ascii',12,16)==='IHDR') return 'image/png';
  if (bytes[0]===255 && bytes[1]===216 && bytes[2]===255 && bytes[bytes.length-2]===255 && bytes[bytes.length-1]===217) return 'image/jpeg';
  if (bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP' && bytes.readUInt32LE(4)+8===bytes.length && ['VP8 ','VP8L','VP8X'].includes(bytes.toString('ascii',12,16))) return 'image/webp';
  return null;
}
export function encodeBannerImage(file: BannerImageFile): string | null {
  const mime=Buffer.isBuffer(file?.buffer)?bannerImageMime(file.buffer):null;
  if (!mime || (file.mimetype && file.mimetype!==mime && file.mimetype!=='application/octet-stream')) return null;
  return `data:${mime};base64,${file.buffer.toString('base64')}`;
}
export function decodeBannerImage(value: string) {
  const match=/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[2].length>Math.ceil(MAX_BANNER_IMAGE_BYTES/3)*4) return null;
  const bytes=Buffer.from(match[2],'base64');
  return bannerImageMime(bytes)===match[1]?{mime:match[1],bytes}:null;
}
export function bannerImageReference(id: string, kind: 'desktop'|'mobile', value: string, updatedAt?: Date) {
  return value.startsWith('data:image/')?`/public/home-banners/${id}/image/${kind}${updatedAt?`?v=${updatedAt.getTime()}`:''}`:value;
}
