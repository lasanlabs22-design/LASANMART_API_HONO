import { pool } from '../db/pool.js';
import { isOwnMedia } from './media.js';
import { text, number, type Clean } from './clean.js';

/**
 * Local: the directory of businesses in Lasan Mart's Local tab.
 *
 * Migrations only run by hand, so — like hoardings — the table makes
 * sure of itself the first time it's needed. Mirrors schema.sql.
 */
let ready: Promise<void> | null = null;

export function ensureLocalTable(): Promise<void> {
  if (!ready) {
    ready = pool
      .query(
        `CREATE TABLE IF NOT EXISTS local_businesses (
           id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
           contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
           phone TEXT NOT NULL UNIQUE,
           name TEXT NOT NULL,
           category TEXT NOT NULL,
           services JSONB NOT NULL DEFAULT '[]'::jsonb,
           about TEXT,
           area TEXT NOT NULL,
           city TEXT NOT NULL,
           address TEXT,
           latitude DOUBLE PRECISION,
           longitude DOUBLE PRECISION,
           photos JSONB NOT NULL DEFAULT '[]'::jsonb,
           status TEXT NOT NULL DEFAULT 'pending',
           review_note TEXT,
           consent_at TIMESTAMPTZ NOT NULL,
           created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
         );
         CREATE INDEX IF NOT EXISTS idx_local_businesses_status
           ON local_businesses(status, created_at DESC);`
      )
      .then(() => undefined)
      .catch((err) => {
        // Let the next call try again rather than caching the failure
        ready = null;
        throw err;
      });
  }

  return ready;
}

/** What anyone browsing sees — nothing about the review or the account */
export const LOCAL_COLUMNS = `id, name, category, services, about, area, city,
  address, latitude, longitude, photos, phone`;

/** What the owner sees of their own */
export const LOCAL_OWNER_COLUMNS = `${LOCAL_COLUMNS}, status, review_note`;

/** What the console sees */
export const LOCAL_TEAM_COLUMNS = `${LOCAL_OWNER_COLUMNS}, contact_id,
  consent_at, created_at, updated_at`;

/**
 * live → in the app. hidden → taken down by the team.
 * pending → waiting for the team. rejected → sent back with a note.
 */
export const LOCAL_STATUSES = ['live', 'hidden', 'pending', 'rejected'] as const;

/**
 * Shared with the app's src/data/localCategories.ts and the console's
 * local/types.ts. Add a new one here first, or saving it fails.
 */
export const LOCAL_CATEGORIES = [
  'home', 'food', 'health', 'beauty', 'education', 'auto', 'events',
  'electronics', 'retail', 'fashion', 'fitness', 'interiors', 'property',
  'travel', 'jewellery', 'finance', 'other',
];

const MAX_SERVICES = 8;
const MAX_PHOTOS = 5;

/** Ten digits for an Indian mobile, however it was typed. Null if it isn't one. */
export function mobile(raw: unknown): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  const ten = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  return /^[6-9]\d{9}$/.test(ten) ? ten : null;
}

/**
 * Checks and tidies a listing. With `creating`, what a listing can't
 * exist without is required; otherwise only the fields present are
 * checked, for a PATCH. Status, phone and consent are not handled here:
 * who may set those differs between the owner and the team.
 */
export function cleanLocal(body: any, creating: boolean): Clean {
  const values: Record<string, unknown> = {};
  const fail = (error: string): Clean => ({ values, error });

  for (const [key, max, label] of [
    ['name', 80, 'Business name'],
    ['area', 80, 'Area'],
    ['city', 60, 'City'],
  ] as const) {
    const v = text(body?.[key], max);
    if (!creating && v === undefined) continue;
    if (!v || v.length < 2) return fail(`${label} is required`);
    values[key] = v;
  }

  if (creating || body.category !== undefined) {
    if (!LOCAL_CATEGORIES.includes(body.category)) return fail('Choose a category');
    values.category = body.category;
  }

  if (creating || body.services !== undefined) {
    const seen = new Set<string>();
    const services: string[] = [];
    for (const raw of Array.isArray(body.services) ? body.services : []) {
      const s = typeof raw === 'string' ? text(raw, 40) : null;
      if (!s || seen.has(s.toLowerCase())) continue;
      seen.add(s.toLowerCase());
      services.push(s);
    }
    if (services.length === 0) return fail('Add at least one service');
    values.services = JSON.stringify(services.slice(0, MAX_SERVICES));
  }

  const about = text(body.about, 500);
  if (about !== undefined) values.about = about;
  const address = text(body.address, 250);
  if (address !== undefined) values.address = address;

  // Coordinates come as a pair or not at all, so a pin is never half set
  const lat = number(body.latitude, -90, 90);
  const lng = number(body.longitude, -180, 180);
  if (lat === false || lng === false) return fail('Location coordinates look wrong');
  if (lat !== undefined || lng !== undefined) {
    const whole = lat != null && lng != null;
    values.latitude = whole ? lat : null;
    values.longitude = whole ? lng : null;
  }

  if (body.photos !== undefined) {
    if (!Array.isArray(body.photos)) return fail('Photos must be a list');
    // Only images in our own Cloudinary account — the app shows these
    values.photos = JSON.stringify(
      body.photos.filter((p: unknown) => isOwnMedia(p, 'image')).slice(0, MAX_PHOTOS)
    );
  }

  return { values };
}
