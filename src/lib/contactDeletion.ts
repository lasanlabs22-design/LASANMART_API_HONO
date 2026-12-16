import { pool } from '../db/pool.js';
import { deleteVideo } from './cloudinary.js';
import { deletablePublicId, fileStillUsed } from './media.js';
import { ensureReportsTable } from './reelReports.js';
import { ensureLocalTable } from './local.js';
import { removeUnusedPhotos } from './photoCleanup.js';

/**
 * Removes everything we hold about one contact. Irreversible.
 * Shared by the console's deletion tool and the app's "Delete account",
 * so both always remove the same things.
 *
 * Returns how many video files were freed on Cloudinary.
 */
export async function deleteContactData(contactId: string): Promise<number> {
  const client = await pool.connect();

  let reels: { public_id: string | null; video_url: string | null }[];
  let phone: string | undefined;
  let listingPhotos: unknown;

  try {
    // Collect the Cloudinary ids before the rows disappear
    reels = (
      await client.query(
        'SELECT public_id, video_url FROM reels WHERE contact_id = $1',
        [contactId]
      )
    ).rows;

    phone = (
      await client.query('SELECT phone FROM contacts WHERE id = $1', [contactId])
    ).rows[0]?.phone;

    await ensureReportsTable();
    await ensureLocalTable();

    await client.query('BEGIN');

    // Reports they filed carry their number, so those go too
    if (phone) {
      await client.query('DELETE FROM reel_reports WHERE reporter = $1', [
        `phone:${phone}`,
      ]);

      // By number, so one the team added for them goes as well
      listingPhotos = (
        await client.query(
          'DELETE FROM local_businesses WHERE phone = $1 RETURNING photos',
          [phone]
        )
      ).rows[0]?.photos;
    }

    // Order matters where foreign keys don't cascade
    await client.query('DELETE FROM reel_likes WHERE contact_id = $1', [contactId]);
    await client.query('DELETE FROM notifications WHERE contact_id = $1', [contactId]);
    await client.query('DELETE FROM reels WHERE contact_id = $1', [contactId]);
    await client.query('DELETE FROM requests WHERE contact_id = $1', [contactId]);
    await client.query('DELETE FROM contacts WHERE id = $1', [contactId]);

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Free the video files. Done after the commit — a stray file is
  // better than a half-finished deletion. Only each reel's own file,
  // and only if nothing else plays it.
  let filesRemoved = 0;
  for (const row of reels) {
    const publicId = deletablePublicId(row);
    if (!publicId || (await fileStillUsed(publicId))) continue;

    if (await deleteVideo(publicId)) filesRemoved += 1;
  }

  // Their profile photo, logo and listing photos
  if (phone) await removeUnusedPhotos(phone, listingPhotos);

  return filesRemoved;
}
