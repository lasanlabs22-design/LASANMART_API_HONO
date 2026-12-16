import { pool } from '../db/pool.js';
import { deleteImage, listImages } from './cloudinary.js';
import { photoFolder, publicIdFromUrl } from './media.js';
import { ensureHoardingsTable } from './hoardings.js';
import { ensureLocalTable } from './local.js';

/**
 * Deletes a person's uploaded photos once nothing shows them. Call it
 * after the rows are gone: whatever a profile, listing or hoarding still
 * points at is kept, so deleting a Lasan Mart account leaves the photo on
 * the same number's Lasan Hub profile alone.
 *
 * `listingPhotos` is for a Local listing that was just removed. The team
 * uploads those into a shared folder, so they aren't found by number.
 *
 * Never throws — a stray file is better than a failed deletion.
 */
export async function removeUnusedPhotos(
  phone: string,
  listingPhotos: unknown = []
): Promise<number> {
  try {
    const ids = new Set(await listImages(`${photoFolder(phone)}/`));

    for (const url of Array.isArray(listingPhotos) ? listingPhotos : []) {
      const id = publicIdFromUrl(url, 'image');
      if (id?.startsWith('local/')) ids.add(id);
    }

    let removed = 0;
    for (const id of ids) {
      if (await photoStillUsed(id)) continue;
      if (await deleteImage(id)) removed += 1;
    }
    return removed;
  } catch (err) {
    console.error('Could not clean up photos:', err);
    return 0;
  }
}

async function photoStillUsed(publicId: string): Promise<boolean> {
  await ensureLocalTable();
  await ensureHoardingsTable();

  const result = await pool.query(
    `SELECT 1 FROM (
       SELECT photo_url AS url FROM contacts
       UNION ALL SELECT logo_url FROM contacts
       UNION ALL SELECT photo_url FROM influencers
       UNION ALL SELECT jsonb_array_elements_text(photos) FROM local_businesses
       UNION ALL SELECT jsonb_array_elements_text(photos) FROM hoardings
     ) shown
     WHERE strpos(url, $1) > 0
     LIMIT 1`,
    [publicId]
  );
  return result.rows.length > 0;
}
