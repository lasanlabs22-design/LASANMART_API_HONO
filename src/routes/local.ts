import { Hono } from 'hono';
import { pool } from '../db/pool.js';
import { adminAuth } from '../middleware/adminAuth.js';
import { requirePhone } from '../middleware/requirePhone.js';
import { rateLimit, HOUR, MINUTE } from '../lib/rateLimit.js';
import { signedUpload } from '../lib/uploadSignature.js';
import { createNotification } from '../lib/notifications.js';
import { pushToContact } from '../lib/push.js';
import { text } from '../lib/clean.js';
import { removeUnusedPhotos } from '../lib/photoCleanup.js';
import {
  ensureLocalTable,
  cleanLocal,
  mobile,
  LOCAL_COLUMNS,
  LOCAL_OWNER_COLUMNS,
  LOCAL_TEAM_COLUMNS,
  LOCAL_STATUSES,
} from '../lib/local.js';

/* ================= Customer-facing ================= */

export const localRoute = new Hono<{ Variables: { phone: string } }>();

/**
 * GET /local
 * Every live business. Public — anyone may browse without signing in.
 * The app searches and sorts by distance itself, which holds up for the
 * first city; past the limit this needs searching in the database.
 */
localRoute.get('/', rateLimit('local-list', 300, MINUTE), async (c) => {
  try {
    await ensureLocalTable();
    const result = await pool.query(
      `SELECT ${LOCAL_COLUMNS}
         FROM local_businesses
        WHERE status = 'live'
        ORDER BY created_at DESC
        LIMIT 1000`
    );
    return c.json({ businesses: result.rows });
  } catch (err) {
    console.error('Failed to load local businesses:', err);
    return c.json({ error: 'Could not load businesses' }, 500);
  }
});

/* ---------- The owner's own listing ----------
   One per verified number, and that number is the one shown to
   customers — so nobody can list a phone that isn't theirs. */

/** GET /local/mine */
localRoute.get('/mine', requirePhone, async (c) => {
  try {
    await ensureLocalTable();
    const result = await pool.query(
      `SELECT ${LOCAL_OWNER_COLUMNS} FROM local_businesses WHERE phone = $1`,
      [c.get('phone')]
    );
    return c.json({ business: result.rows[0] || null });
  } catch (err) {
    console.error('Failed to load own listing:', err);
    return c.json({ error: 'Could not load your listing' }, 500);
  }
});

/**
 * PUT /local/mine
 * Lists the business, or replaces what's there. Either way it waits for
 * the team, and stays out of the app until they approve it. Saving again
 * without changing anything leaves its status alone.
 *
 * `agreed` is the owner saying their details may be public. `ownerName`
 * starts a contact for a number we don't know yet.
 */
localRoute.put('/mine', requirePhone, rateLimit('local-listing', 30, HOUR), async (c) => {
  const phone = c.get('phone');

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Body must be valid JSON' }, 400);
  }

  const { values, error } = cleanLocal(body, true);
  if (error) return c.json({ error }, 400);
  if (values.latitude == null) {
    return c.json({ error: 'Set your location on the map' }, 400);
  }
  if (body.agreed !== true) {
    return c.json({ error: 'Please agree to show your details to customers' }, 400);
  }

  try {
    await ensureLocalTable();

    // Decisions are sent to a contact, so there has to be one
    let contactId: string | undefined = (
      await pool.query('SELECT id FROM contacts WHERE phone = $1', [phone])
    ).rows[0]?.id;

    if (!contactId) {
      const ownerName = text(body.ownerName, 100);
      if (!ownerName || ownerName.length < 2) {
        return c.json({ error: 'Add your name' }, 400);
      }
      contactId = (
        await pool.query(
          `INSERT INTO contacts (name, phone) VALUES ($1, $2)
           ON CONFLICT (phone) DO UPDATE SET updated_at = now()
           RETURNING id`,
          [ownerName, phone]
        )
      ).rows[0].id;
    }

    // Anything left out is cleared: this is the whole form, every time
    const row: Record<string, unknown> = {
      about: null,
      address: null,
      photos: '[]',
      ...values,
      contact_id: contactId,
    };
    const columns = Object.keys(row);
    const content = columns.filter((col) => col !== 'contact_id');
    const same = content
      .map((col) => `l.${col} IS NOT DISTINCT FROM EXCLUDED.${col}`)
      .join(' AND ');

    const result = await pool.query(
      `INSERT INTO local_businesses AS l (phone, consent_at, ${columns.join(', ')})
       VALUES ($1, now(), ${columns.map((_, i) => `$${i + 2}`).join(', ')})
       ON CONFLICT (phone) DO UPDATE SET
         ${columns.map((col) => `${col} = EXCLUDED.${col}`).join(', ')},
         status = CASE WHEN ${same} THEN l.status ELSE 'pending' END,
         review_note = CASE WHEN ${same} THEN l.review_note ELSE NULL END,
         updated_at = now()
       RETURNING ${LOCAL_OWNER_COLUMNS}`,
      [phone, ...Object.values(row)]
    );

    return c.json({ success: true, business: result.rows[0] });
  } catch (err) {
    console.error('Failed to save own listing:', err);
    return c.json({ error: 'Could not save your listing' }, 500);
  }
});

/** DELETE /local/mine — gone from the app straight away */
localRoute.delete('/mine', requirePhone, async (c) => {
  try {
    await ensureLocalTable();
    const phone = c.get('phone');
    const result = await pool.query(
      'DELETE FROM local_businesses WHERE phone = $1 RETURNING photos',
      [phone]
    );
    if (result.rows[0]) void removeUnusedPhotos(phone, result.rows[0].photos);
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete own listing:', err);
    return c.json({ error: 'Could not remove your listing' }, 500);
  }
});

/* ================= Team-facing (admin console) ================= */

export const adminLocalRoute = new Hono();

// Everything below needs the admin key
adminLocalRoute.use('*', adminAuth);

/** GET /admin/local — all of them, with who owns each one */
adminLocalRoute.get('/', async (c) => {
  try {
    await ensureLocalTable();

    const [list, counts] = await Promise.all([
      pool.query(
        `SELECT l.*, c.name AS owner_name
           FROM (SELECT ${LOCAL_TEAM_COLUMNS} FROM local_businesses) l
           LEFT JOIN contacts c ON c.id = l.contact_id
          ORDER BY l.created_at DESC
          LIMIT 2000`
      ),
      pool.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'live')::int AS live,
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
          COUNT(DISTINCT category) FILTER (WHERE status = 'live')::int AS categories
        FROM local_businesses
      `),
    ]);

    return c.json({ businesses: list.rows, stats: counts.rows[0] });
  } catch (err) {
    console.error('Failed to load local businesses:', err);
    return c.json({ error: 'Could not load businesses' }, 500);
  }
});

/** POST /admin/local/upload-signature — signs one photo upload */
adminLocalRoute.post('/upload-signature', (c) => c.json(signedUpload('local')));

/**
 * POST /admin/local
 * The team adding a business for its owner, live straight away.
 * `ownerAgreed` is the team confirming the owner said yes. If the owner
 * later signs in with this number, the listing is theirs to edit.
 */
adminLocalRoute.post('/', async (c) => {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Body must be valid JSON' }, 400);
  }

  const { values, error } = cleanLocal(body, true);
  if (error) return c.json({ error }, 400);

  const phone = mobile(body.phone);
  if (!phone) return c.json({ error: 'Enter a 10-digit mobile number' }, 400);
  if (body.ownerAgreed !== true) {
    return c.json({ error: 'Confirm the owner agreed to be listed' }, 400);
  }

  const columns = Object.keys(values);

  try {
    await ensureLocalTable();

    const result = await pool.query(
      `INSERT INTO local_businesses
         (phone, contact_id, status, consent_at, ${columns.join(', ')})
       VALUES ($1, (SELECT id FROM contacts WHERE phone = $1), 'live', now(),
         ${columns.map((_, i) => `$${i + 2}`).join(', ')})
       ON CONFLICT (phone) DO NOTHING
       RETURNING ${LOCAL_TEAM_COLUMNS}`,
      [phone, ...Object.values(values)]
    );

    if (result.rows.length === 0) {
      return c.json({ error: 'A business with this number is already listed' }, 409);
    }
    return c.json({ success: true, business: result.rows[0] }, 201);
  } catch (err) {
    console.error('Failed to add local business:', err);
    return c.json({ error: 'Could not save the business' }, 500);
  }
});

/**
 * PATCH /admin/local/:id
 * Edit details, hide, approve (status live) or send back (status
 * rejected + reviewNote). The owner hears about approvals and send-backs.
 */
adminLocalRoute.patch('/:id', async (c) => {
  const id = c.req.param('id');

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Body must be valid JSON' }, 400);
  }

  const { values, error } = cleanLocal(body, false);
  if (error) return c.json({ error }, 400);

  if (body.status !== undefined) {
    if (!LOCAL_STATUSES.includes(body.status)) {
      return c.json({ error: 'Status must be live, hidden, pending or rejected' }, 400);
    }
    const note = text(body.reviewNote, 500) ?? null;
    if (body.status === 'rejected' && !note) {
      return c.json({ error: 'Add a note telling the owner what to fix' }, 400);
    }
    values.status = body.status;
    values.review_note = body.status === 'rejected' ? note : null;
  }

  const columns = Object.keys(values);
  if (columns.length === 0) return c.json({ error: 'Nothing to update' }, 400);

  try {
    await ensureLocalTable();

    // What it was, so the owner is told once per decision, not per edit
    const was = (
      await pool.query('SELECT status FROM local_businesses WHERE id = $1', [id])
    ).rows[0]?.status;

    const result = await pool.query(
      `UPDATE local_businesses
          SET ${columns.map((col, i) => `${col} = $${i + 1}`).join(', ')},
              updated_at = now()
        WHERE id = $${columns.length + 1}
        RETURNING ${LOCAL_TEAM_COLUMNS}`,
      [...Object.values(values), id]
    );

    const b = result.rows[0];
    if (!b) return c.json({ error: 'Business not found' }, 404);

    if (b.contact_id && b.status !== was) {
      if (b.status === 'live' && (was === 'pending' || was === 'rejected')) {
        await tellOwner(
          b.contact_id,
          'Your business is live',
          `"${b.name}" is now in Local, where customers can find and call you.`
        );
      } else if (b.status === 'rejected') {
        await tellOwner(
          b.contact_id,
          'Your listing needs a change',
          `"${b.name}": ${b.review_note}`
        );
      }
    }

    return c.json({ success: true, business: b });
  } catch (err) {
    console.error('Failed to update local business:', err);
    return c.json({ error: 'Could not update the business' }, 500);
  }
});

/** DELETE /admin/local/:id */
adminLocalRoute.delete('/:id', async (c) => {
  try {
    await ensureLocalTable();
    const result = await pool.query(
      'DELETE FROM local_businesses WHERE id = $1 RETURNING phone, photos',
      [c.req.param('id')]
    );
    const gone = result.rows[0];
    if (!gone) return c.json({ error: 'Business not found' }, 404);
    void removeUnusedPhotos(gone.phone, gone.photos);
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete local business:', err);
    return c.json({ error: 'Could not delete the business' }, 500);
  }
});

/** In the app's bell and on their phone. Neither ever throws. */
async function tellOwner(contactId: string, title: string, body: string) {
  await createNotification(contactId, { type: 'local', title, body });
  await pushToContact(contactId, title, body, { type: 'local' });
}
