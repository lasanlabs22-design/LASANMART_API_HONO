import crypto from 'crypto';
import { config } from '../config.js';

const API = `https://api.cloudinary.com/v1_1/${config.cloudinary.cloudName}`;

/**
 * Deletes one file from Cloudinary.
 *
 * Cloudinary's delete API needs a signature: a SHA-1 hash of the
 * parameters plus your API secret. That's why this runs on the server
 * and never in a browser.
 */
async function destroy(publicId: string, kind: 'video' | 'image'): Promise<boolean> {
  if (!publicId) return false;

  const timestamp = Math.round(Date.now() / 1000);

  const signature = crypto
    .createHash('sha1')
    .update(
      `public_id=${publicId}&timestamp=${timestamp}${config.cloudinary.apiSecret}`
    )
    .digest('hex');

  const form = new URLSearchParams({
    public_id: publicId,
    timestamp: String(timestamp),
    api_key: config.cloudinary.apiKey,
    signature,
  });

  try {
    const res = await fetch(`${API}/${kind}/destroy`, { method: 'POST', body: form });

    const data = await res.json();
    return data?.result === 'ok';
  } catch (err) {
    console.error('Cloudinary delete failed:', err);
    return false;
  }
}

export const deleteVideo = (publicId: string) => destroy(publicId, 'video');
export const deleteImage = (publicId: string) => destroy(publicId, 'image');

/** Public ids of the images whose id starts with `prefix` */
export async function listImages(prefix: string): Promise<string[]> {
  const { apiKey, apiSecret } = config.cloudinary;
  const query = new URLSearchParams({ prefix, max_results: '500' });

  const res = await fetch(`${API}/resources/image/upload?${query}`, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString('base64')}`,
    },
  });
  if (!res.ok) throw new Error(`Cloudinary list failed (${res.status})`);

  const data = await res.json();
  return (data.resources ?? []).map((r: { public_id: string }) => r.public_id);
}
