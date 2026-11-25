export const IMAGE_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export function imageObjectName(type: string): string | null {
  const ext = IMAGE_EXT[type];
  if (!ext) return null;
  return `img_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}.${ext}`;
}
