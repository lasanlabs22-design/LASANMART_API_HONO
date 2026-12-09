import { Hono } from 'hono';
import { pool } from '../db/pool.js';
import { adminAuth } from '../middleware/adminAuth.js';
import { requirePhone } from '../middleware/requirePhone.js';
import { rateLimit, HOUR } from '../lib/rateLimit.js';
import { signedUpload } from '../lib/uploadSignature.js';
import { notifyPartner } from '../lib/partnerNotify.js';
import {
  ensureHoardingsTable,
  HOARDING_COLUMNS,
  HOARDING_TEAM_COLUMNS,
  TEAM_ONLY_FIELDS,
  AVAILABILITY_FIELDS,
  cleanHoarding,
  isHoardingVendor,
} from '../lib/hoardings.js';

/* ================= Customer-facing ================= */

export const hoardingsRoute = new Hono();

/**
 * GET /hoardings
 * Every live hoarding, plus the cities and areas they're in so the app
 * can offer them as filters. Public — someone browsing may not have
 * signed in yet. The app filters and sorts by distance itself; the
 * list is the team's own inventory, so it stays small.
 */
hoardingsRoute.get('/', async (c) => {
  try {
    await ensureHoardingsTable();

    const result = await pool.query(
      `SELECT ${HOARDING_COLUMNS}
         FROM hoardings
        WHERE status = 'live'
        ORDER BY city, area, sort_order DESC, created_at DESC
        LIMIT 500`
    );

    // { city, areas[] }, both alphabetical
    const byCity = new Map<string, Set<string>>();
    for (const h of result.rows) {
      if (!byCity.has(h.city)) byCity.set(h.city, new Set());
      byCity.get(h.city)!.add(h.area);
    }
    const cities = [...byCity.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([city, areas]) => ({
        city,
        areas: [...areas].sort((a, b) => a.localeCompare(b)),
      }));

    return c.json({ hoardings: result.rows, cities });
  } catch (err) {
    console.error('Failed to load hoardings:', err);
    return c.json({ error: 'Could not load hoardings' }, 500);
  }
});

/* ================= Team-facing (admin console) ================= */

export const adminHoardingsRoute = new Hono();

// Everything below needs the admin key
adminHoardingsRoute.use('*', adminAuth);

/**
 * GET /admin/hoardings
 * All of them, hidden and pending ones included, with counts for the
 * page header. Vendor listings carry who sent them, so the team can
 * call before approving.
 */
adminHoardingsRoute.get('/', async (c) => {
  try {
    await ensureHoardingsTable();

    const [list, counts, vendors] = await Promise.all([
      pool.query(
        `SELECT h.*,
                CASE WHEN i.id IS NULL THEN NULL ELSE json_build_object(
                  'id', i.id,
                  'name', i.name,
                  'company_name', i.company_name,
                  'phone', i.phone,
                  'status', i.status
                ) END AS vendor
           FROM (SELECT ${HOARDING_TEAM_COLUMNS} FROM hoardings) h
           LEFT JOIN influencers i ON i.id = h.vendor_id
          ORDER BY h.city, h.area, h.sort_order DESC, h.created_at DESC
          LIMIT 1000`
      ),
      pool.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'live')::int AS live,
          COUNT(*) FILTER (WHERE status = 'live' AND availability = 'available')::int AS available,
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
          COUNT(DISTINCT city) FILTER (WHERE status = 'live')::int AS cities
        FROM hoardings
      `),
      // Hoarding vendors are reviewed here, not on the Lasan Hub page
      pool.query(
        `SELECT i.id, i.name, i.phone, i.email, i.photo_url, i.company_name,
                i.city, i.bio, i.status, i.review_note, i.reviewed_at,
                i.created_at,
                COUNT(h.id)::int AS listings,
                COUNT(h.id) FILTER (WHERE h.status = 'live')::int AS live_listings
           FROM influencers i
           LEFT JOIN hoardings h ON h.vendor_id = i.id
          WHERE ${isHoardingVendor('i')}
          GROUP BY i.id
          ORDER BY CASE i.status WHEN 'pending' THEN 0 ELSE 1 END,
                   i.created_at DESC
          LIMIT 500`
      ),
    ]);

    const vendorStats = {
      vendors: vendors.rows.length,
      vendors_pending: vendors.rows.filter((v) => v.status === 'pending').length,
    };

    return c.json({
      hoardings: list.rows,
      stats: { ...counts.rows[0], ...vendorStats },
      vendors: vendors.rows,
    });
  } catch (err) {
    console.error('Failed to load hoardings:', err);
    return c.json({ error: 'Could not load hoardings' }, 500);
  }
});

/**
 * POST /admin/hoardings/upload-signature
 * Signs one photo upload into the hoardings folder. The secret stays
 * here; the console uploads straight to Cloudinary with this.
 */
adminHoardingsRoute.post('/upload-signature', (c) =>
  c.json(signedUpload('hoardings'))
);

/**
 * POST /admin/hoardings
 * The team adding a hoarding.
 */
adminHoardingsRoute.post('/', async (c) => {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Body must be valid JSON' }, 400);
  }

  const { values, error } = cleanHoarding(body, true);
  if (error) return c.json({ error }, 400);

  const columns = Object.keys(values);
  const params = Object.values(values);

  try {
    await ensureHoardingsTable();

    const result = await pool.query(
      `INSERT INTO hoardings (${columns.join(', ')})
       VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})
       RETURNING ${HOARDING_TEAM_COLUMNS}`,
      params
    );

    return c.json({ success: true, hoarding: result.rows[0] }, 201);
  } catch (err) {
    console.error('Failed to create hoarding:', err);
    return c.json({ error: 'Could not save the hoarding' }, 500);
  }
});

/**
 * PATCH /admin/hoardings/:id
 * Edit any field — including marking it booked, hiding it, or
 * approving (status live) / rejecting (status rejected + reviewNote)
 * a vendor's listing. The vendor hears about approvals and rejections.
 */
adminHoardingsRoute.patch('/:id', async (c) => {
  const id = c.req.param('id');

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Body must be valid JSON' }, 400);
  }

  const { values, error } = cleanHoarding(body, false);
  if (error) return c.json({ error }, 400);

  const columns = Object.keys(values);
  if (columns.length === 0) {
    return c.json({ error: 'Nothing to update' }, 400);
  }

  const params = [...Object.values(values), id];

  try {
    await ensureHoardingsTable();

    // What it was, so the vendor is told once per decision, not per edit
    const before = await pool.query(
      'SELECT status FROM hoardings WHERE id = $1',
      [id]
    );

    const result = await pool.query(
      `UPDATE hoardings
          SET ${columns.map((col, i) => `${col} = $${i + 1}`).join(', ')},
              updated_at = now()
        WHERE id = $${params.length}
        RETURNING ${HOARDING_TEAM_COLUMNS}`,
      params
    );

    if (result.rows.length === 0) {
      return c.json({ error: 'Hoarding not found' }, 404);
    }

    const h = result.rows[0];
    const was = before.rows[0]?.status;

    if (h.vendor_id && h.status !== was) {
      if (h.status === 'live' && (was === 'pending' || was === 'rejected')) {
        await notifyPartner(h.vendor_id, {
          type: 'hoarding',
          title: 'Your hoarding is live',
          body: `"${h.title}" is now on Lasan Mart, where businesses can find and book it.`,
        });
      }

      if (h.status === 'rejected') {
        await notifyPartner(h.vendor_id, {
          type: 'hoarding',
          title: 'A hoarding needs changes',
          body: `"${h.title}": ${h.review_note}`,
        });
      }
    }

    return c.json({ success: true, hoarding: h });
  } catch (err) {
    console.error('Failed to update hoarding:', err);
    return c.json({ error: 'Could not update the hoarding' }, 500);
  }
});

/**
 * DELETE /admin/hoardings/:id
 * Removes the listing. Its photos stay in Cloudinary — a stray image
 * costs nothing, and requests that mention it keep their context.
 */
adminHoardingsRoute.delete('/:id', async (c) => {
  const id = c.req.param('id');

  try {
    await ensureHoardingsTable();

    const result = await pool.query(
      'DELETE FROM hoardings WHERE id = $1 RETURNING id',
      [id]
    );

    if (result.rows.length === 0) {
      return c.json({ error: 'Hoarding not found' }, 404);
    }

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete hoarding:', err);
    return c.json({ error: 'Could not delete the hoarding' }, 500);
  }
});

/* ================= Vendor-facing (Lasan Hub) ================= */

export const vendorHoardingsRoute = new Hono<{ Variables: { phone: string } }>();

vendorHoardingsRoute.use('*', requirePhone);

/** Most listings one vendor can hold — well above any real inventory */
const MAX_PER_VENDOR = 200;

/**
 * The signed-in partner, if they may list hoardings: a vendor who
 * picked Hoardings, and isn't rejected or paused. Null otherwise.
 */
async function hoardingVendor(phone: string): Promise<{ id: string } | null> {
  const result = await pool.query(
    `SELECT i.id FROM influencers i
      WHERE i.phone = $1 AND ${isHoardingVendor('i')}
        AND i.status IN ('pending', 'approved')`,
    [phone]
  );
  return result.rows[0] ? { id: result.rows[0].id } : null;
}

const NOT_ALLOWED = {
  error: 'Only hoarding vendors with an active profile can list hoardings',
};

/** Drops anything only the team may set */
function vendorFields(body: any): Record<string, unknown> {
  const clean = { ...(body || {}) };
  for (const key of TEAM_ONLY_FIELDS) delete clean[key];
  return clean;
}

/**
 * What a customer needs to judge a site. The console can add a bare
 * listing; a vendor's must be complete enough to review.
 */
function missingForReview(h: Record<string, any>): string | null {
  const photos = typeof h.photos === 'string' ? JSON.parse(h.photos) : h.photos;
  if (!Array.isArray(photos) || photos.length === 0) return 'Add at least one photo';
  if (!h.width_ft || !h.height_ft) return 'Add the width and height';
  if (!h.price_per_month) return 'Add the price per month';
  return null;
}

/**
 * GET /influencers/hoardings
 * Everything this vendor has listed, whatever its review state.
 */
vendorHoardingsRoute.get('/', async (c) => {
  try {
    await ensureHoardingsTable();
    const vendor = await hoardingVendor(c.get('phone'));
    if (!vendor) return c.json(NOT_ALLOWED, 403);

    const result = await pool.query(
      `SELECT ${HOARDING_TEAM_COLUMNS}
         FROM hoardings
        WHERE vendor_id = $1
        ORDER BY created_at DESC
        LIMIT ${MAX_PER_VENDOR}`,
      [vendor.id]
    );

    return c.json({ hoardings: result.rows });
  } catch (err) {
    console.error('Failed to load vendor hoardings:', err);
    return c.json({ error: 'Could not load your hoardings' }, 500);
  }
});

/**
 * POST /influencers/hoardings
 * A vendor listing a site. Same fields as the console sends; it waits
 * as pending until the team approves it.
 */
vendorHoardingsRoute.post(
  '/',
  rateLimit('vendor-hoarding', 30, HOUR),
  async (c) => {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Body must be valid JSON' }, 400);
    }

    const { values, error } = cleanHoarding(vendorFields(body), true);
    if (error) return c.json({ error }, 400);

    const missing = missingForReview(values);
    if (missing) return c.json({ error: missing }, 400);

    try {
      await ensureHoardingsTable();
      const vendor = await hoardingVendor(c.get('phone'));
      if (!vendor) return c.json(NOT_ALLOWED, 403);

      const count = await pool.query(
        'SELECT COUNT(*)::int AS n FROM hoardings WHERE vendor_id = $1',
        [vendor.id]
      );
      if (count.rows[0].n >= MAX_PER_VENDOR) {
        return c.json({ error: 'You have listed the most hoardings we allow' }, 400);
      }

      values.vendor_id = vendor.id;
      values.status = 'pending';

      const columns = Object.keys(values);
      const result = await pool.query(
        `INSERT INTO hoardings (${columns.join(', ')})
         VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})
         RETURNING ${HOARDING_TEAM_COLUMNS}`,
        Object.values(values)
      );

      return c.json({ success: true, hoarding: result.rows[0] }, 201);
    } catch (err) {
      console.error('Failed to create vendor hoarding:', err);
      return c.json({ error: 'Could not save the hoarding' }, 500);
    }
  }
);

/**
 * PATCH /influencers/hoardings/:id
 * A vendor editing their own listing. Any change to the details sends
 * it back to review (and off Lasan Mart until approved again); marking
 * it booked or available doesn't.
 */
vendorHoardingsRoute.patch(
  '/:id',
  rateLimit('vendor-hoarding-edit', 120, HOUR),
  async (c) => {
    const id = c.req.param('id');

    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Body must be valid JSON' }, 400);
    }

    const fields = vendorFields(body);
    const { values, error } = cleanHoarding(fields, false);
    if (error) return c.json({ error }, 400);

    if (Object.keys(values).length === 0) {
      return c.json({ error: 'Nothing to update' }, 400);
    }

    const availabilityOnly = Object.keys(fields).every((k) =>
      (AVAILABILITY_FIELDS as readonly string[]).includes(k)
    );

    try {
      await ensureHoardingsTable();
      const vendor = await hoardingVendor(c.get('phone'));
      if (!vendor) return c.json(NOT_ALLOWED, 403);

      const current = await pool.query(
        `SELECT ${HOARDING_TEAM_COLUMNS} FROM hoardings
          WHERE id = $1 AND vendor_id = $2`,
        [id, vendor.id]
      );
      if (current.rows.length === 0) {
        return c.json({ error: 'Hoarding not found' }, 404);
      }

      if (!availabilityOnly) {
        // The edited listing must still be complete enough to review
        const missing = missingForReview({ ...current.rows[0], ...values });
        if (missing) return c.json({ error: missing }, 400);

        values.status = 'pending';
        values.review_note = null;
      }

      const columns = Object.keys(values);
      const params = [...Object.values(values), id, vendor.id];

      const result = await pool.query(
        `UPDATE hoardings
            SET ${columns.map((col, i) => `${col} = $${i + 1}`).join(', ')},
                updated_at = now()
          WHERE id = $${params.length - 1} AND vendor_id = $${params.length}
          RETURNING ${HOARDING_TEAM_COLUMNS}`,
        params
      );

      return c.json({ success: true, hoarding: result.rows[0] });
    } catch (err) {
      console.error('Failed to update vendor hoarding:', err);
      return c.json({ error: 'Could not update the hoarding' }, 500);
    }
  }
);

/**
 * DELETE /influencers/hoardings/:id
 * A vendor taking down one of their own listings.
 */
vendorHoardingsRoute.delete('/:id', async (c) => {
  const id = c.req.param('id');

  try {
    await ensureHoardingsTable();
    const vendor = await hoardingVendor(c.get('phone'));
    if (!vendor) return c.json(NOT_ALLOWED, 403);

    const result = await pool.query(
      'DELETE FROM hoardings WHERE id = $1 AND vendor_id = $2 RETURNING id',
      [id, vendor.id]
    );

    if (result.rows.length === 0) {
      return c.json({ error: 'Hoarding not found' }, 404);
    }

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete vendor hoarding:', err);
    return c.json({ error: 'Could not delete the hoarding' }, 500);
  }
});
