import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { config } from './config.js';
import { requestsRoute } from './routes/requests.js';
import { notificationsRoute } from './routes/notifications.js';
import { reelsRoute } from './routes/reels.js';
import { adminRoute } from './routes/admin.js';
import { influencersRoute } from './routes/influencers.js';
import { uploadsRoute } from './routes/uploads.js';
import { accountRoute } from './routes/account.js';
import {
  hoardingsRoute,
  adminHoardingsRoute,
  vendorHoardingsRoute,
} from './routes/hoardings.js';
import { localRoute, adminLocalRoute } from './routes/local.js';

const app = new Hono();

/**
 * The console runs on a different domain, so the browser needs explicit
 * permission to call this API. Only these origins are allowed —
 * the admin password is the real protection, but there's no reason
 * to let any website on the internet try.
 *
 * The mobile app isn't affected by CORS at all; that's a browser rule.
 */
app.use(
  '/admin/*',
  cors({
    origin: [
      'https://admin.lasanmart.com',
      'https://lsm-admin-console.vercel.app',
      'http://localhost:3001',
      'http://localhost:3000',
    ],
    allowHeaders: ['Content-Type', 'x-admin-key'],
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  })
);

app.get('/', (c) => {
  return c.json({
    status: 'ok',
    service: 'Lasan Mart API',
    time: new Date().toISOString(),
  });
});

/**
 * Nothing we accept is bigger than a form of text — media goes straight
 * to Cloudinary. A cap stops anyone filling the database with junk.
 */
app.use(
  '*',
  bodyLimit({
    maxSize: 256 * 1024,
    onError: (c) => c.json({ error: 'Request is too large' }, 413),
  })
);

/* ---------- Customer-facing (used by the mobile app) ---------- */
app.route('/requests', requestsRoute);
// Before /influencers — a vendor's own hoardings, from Lasan Hub
app.route('/influencers/hoardings', vendorHoardingsRoute);
app.route('/notifications', notificationsRoute);
app.route('/reels', reelsRoute);
app.route('/influencers', influencersRoute);
app.route('/uploads', uploadsRoute);
app.route('/account', accountRoute);
app.route('/hoardings', hoardingsRoute);
app.route('/local', localRoute);

/* ---------- Team-facing (used by the admin console) ---------- */
// Before /admin, so its own admin-key check handles these paths
app.route('/admin/hoardings', adminHoardingsRoute);
app.route('/admin/local', adminLocalRoute);
app.route('/admin', adminRoute);

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`Lasan Mart API running on http://localhost:${info.port}`);
});
