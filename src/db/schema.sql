CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  email TEXT,
  company_name TEXT,
  company_description TEXT,
  sector TEXT,
  city TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  contact_id TEXT NOT NULL REFERENCES contacts(id),
  type TEXT NOT NULL CHECK (type IN ('service', 'custom', 'plan', 'influencer')),
  title TEXT,
  description TEXT,
  details JSONB,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'in_progress', 'closed')),
  email_sent BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_requests_contact_id ON requests(contact_id);
CREATE INDEX IF NOT EXISTS idx_requests_type ON requests(type);

-- Assignment: who on the team is handling this request
ALTER TABLE requests ADD COLUMN IF NOT EXISTS assigned_to TEXT;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;

-- Internal notes the team adds while working a request
ALTER TABLE requests ADD COLUMN IF NOT EXISTS internal_note TEXT;

-- Track when the team last touched it
ALTER TABLE requests ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- The question the description answers, when the app asked a specific
-- one (also ensured at runtime — see lib/requestColumns.ts)
ALTER TABLE requests ADD COLUMN IF NOT EXISTS description_label TEXT;

-- Useful indexes for the dashboard's most common queries
CREATE INDEX IF NOT EXISTS idx_requests_created_at ON requests(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);
CREATE INDEX IF NOT EXISTS idx_requests_assigned_to ON requests(assigned_to);

-- Notifications shown to the customer inside the app
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  request_id TEXT REFERENCES requests(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'status',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_notifications_contact ON notifications(contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(contact_id) WHERE read_at IS NULL;

-- Lasan Vibes: short videos shown in the app
CREATE TABLE IF NOT EXISTS reels (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,

  -- Cloudinary
  video_url TEXT NOT NULL,
  thumbnail_url TEXT,
  public_id TEXT,              -- Cloudinary's own id, needed to delete the file
  duration NUMERIC,            -- seconds

  -- Content
  caption TEXT,
  username TEXT NOT NULL,

  -- Who posted it: 'team' from the console, 'user' from the app
  source TEXT NOT NULL DEFAULT 'team' CHECK (source IN ('team', 'user')),
  contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,

  -- Reserved for moderation later; everything is live for now
  status TEXT NOT NULL DEFAULT 'live'
    CHECK (status IN ('live', 'pending', 'hidden')),

  view_count INT NOT NULL DEFAULT 0,
  sort_order INT NOT NULL DEFAULT 0,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reels_feed
  ON reels(status, sort_order DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reels_contact ON reels(contact_id);

-- Push notification tokens, one per device
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS push_token TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS push_updated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_contacts_push ON contacts(push_token)
  WHERE push_token IS NOT NULL;

  -- Who liked what. One row per person per reel.
CREATE TABLE IF NOT EXISTS reel_likes (
  reel_id TEXT NOT NULL REFERENCES reels(id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (reel_id, contact_id)
);

CREATE INDEX IF NOT EXISTS idx_reel_likes_reel ON reel_likes(reel_id);

-- Cached count, so the feed doesn't need a join
ALTER TABLE reels ADD COLUMN IF NOT EXISTS like_count INT NOT NULL DEFAULT 0;

-- Creators applying to join Lasan Mart's influencer network.
-- Deliberately separate from `contacts` — a creator is a different
-- kind of person from a business posting requests.
CREATE TABLE IF NOT EXISTS influencers (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,

  -- Identity. Phone is verified by Firebase before anything is saved.
  phone TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  email TEXT,
  photo_url TEXT,

  -- Their public presence
  instagram_id TEXT,
  followers TEXT,
  category TEXT,
  city TEXT,
  bio TEXT,

  -- What they charge, in rupees per post
  rate_per_post INT,

  -- pending → the admin has not looked yet
  -- approved → visible to businesses in the app
  -- rejected → declined, with a reason
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'paused')),
  review_note TEXT,
  reviewed_at TIMESTAMPTZ,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_influencers_status ON influencers(status);
CREATE INDEX IF NOT EXISTS idx_influencers_created ON influencers(created_at DESC);

-- Anything a creator asks us for — payment queries, profile changes,
-- availability, complaints. Kept loose because we don't yet know
-- what they'll actually ask.
CREATE TABLE IF NOT EXISTS influencer_requests (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  influencer_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,

  type TEXT NOT NULL DEFAULT 'general',
  subject TEXT,
  message TEXT NOT NULL,

  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'contacted', 'in_progress', 'closed')),
  internal_note TEXT,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_inf_requests_influencer
  ON influencer_requests(influencer_id);
CREATE INDEX IF NOT EXISTS idx_inf_requests_status
  ON influencer_requests(status, created_at DESC);

  -- Lasan Hub partners: influencers, vendors and freelancers.
-- One table with a role, because the shared parts — phone, status,
-- review, support requests — far outweigh the differences.
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'influencer';

-- Added separately so re-running the migration doesn't fail on a
-- constraint that already exists
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'influencers_role_check'
  ) THEN
    ALTER TABLE influencers ADD CONSTRAINT influencers_role_check
      CHECK (role IN ('influencer', 'vendor', 'freelancer'));
  END IF;
END $$;

-- Vendor fields
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS company_name TEXT;
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS gst_number TEXT;
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS services JSONB;
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS other_service TEXT;

-- Freelancer fields
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS portfolio_url TEXT;
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS skills JSONB;

-- Vendors and freelancers price by rate card; influencers keep rate_per_post
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS rate_card TEXT;

-- The Lasan Hub phone to push work and review news to. Also added on
-- first use by src/lib/partnerNotify.ts.
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS push_token TEXT;
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS push_updated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_partners_role ON influencers(role, status);

-- A Lasan Mart request handed to a Lasan Hub vendor.
-- Manual assignment for now; the shape supports matching later.
CREATE TABLE IF NOT EXISTS request_assignments (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  partner_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,

  -- offered    → sent, awaiting their answer
  -- accepted   → they've taken it on
  -- declined   → they passed, with a reason
  -- in_progress→ work has started
  -- completed  → they say it's done
  -- withdrawn  → we pulled it back
  status TEXT NOT NULL DEFAULT 'offered'
    CHECK (status IN ('offered','accepted','declined','in_progress','completed','withdrawn')),

  brief TEXT,
  decline_reason TEXT,
  partner_note TEXT,

  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,

  UNIQUE (request_id, partner_id)
);

CREATE INDEX IF NOT EXISTS idx_assignments_request
  ON request_assignments(request_id);
CREATE INDEX IF NOT EXISTS idx_assignments_partner
  ON request_assignments(partner_id, status);

-- How the customer found the work. Deliberately not a 1-5 score —
-- everyone gives 5 and it tells us nothing. Three plain answers,
-- kept internal to our team.
CREATE TABLE IF NOT EXISTS assignment_feedback (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  assignment_id TEXT NOT NULL UNIQUE
    REFERENCES request_assignments(id) ON DELETE CASCADE,
  partner_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,

  -- good / okay / poor
  verdict TEXT NOT NULL CHECK (verdict IN ('good','okay','poor')),
  comment TEXT,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_feedback_partner
  ON assignment_feedback(partner_id);

  -- Profile photo and company logo, hosted on Cloudinary so they
-- survive a reinstall and can be shown in the admin console
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS photo_url TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS logo_url TEXT;

-- Notifications for Lasan Hub partners. Separate from `notifications`,
-- which belongs to Lasan Mart customers.
CREATE TABLE IF NOT EXISTS partner_notifications (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  partner_id TEXT NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
  assignment_id TEXT REFERENCES request_assignments(id) ON DELETE CASCADE,

  -- work    → a job offered or withdrawn
  -- profile → approved, rejected, paused
  type TEXT NOT NULL DEFAULT 'work',
  title TEXT NOT NULL,
  body TEXT NOT NULL,

  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_partner_notif
  ON partner_notifications(partner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_partner_notif_unread
  ON partner_notifications(partner_id) WHERE read_at IS NULL;

  -- Who may post to Lasan Vibes. Off for everyone by default — a person
-- asks, and the team grants it individually.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS can_post_vibes BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS vibes_requested_at TIMESTAMPTZ;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS vibes_reason TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS vibes_decided_at TIMESTAMPTZ;

-- Viewers flagging a Vibes reel. One row per person per reel; the
-- reporter is "phone:<number>" when signed in, "ip:<address>" when not.
-- Also created on first use by src/lib/reelReports.ts.
CREATE TABLE IF NOT EXISTS reel_reports (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  reel_id TEXT NOT NULL REFERENCES reels(id) ON DELETE CASCADE,
  reporter TEXT NOT NULL,
  reason TEXT NOT NULL,
  details TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (reel_id, reporter)
);

CREATE INDEX IF NOT EXISTS idx_reel_reports_reel ON reel_reports(reel_id);

-- Set when the team reviews a report and finds the reel fine. Kept,
-- not deleted, so the same people can't re-flag it.
ALTER TABLE reel_reports ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMPTZ;

-- The queue of people waiting on an answer
CREATE INDEX IF NOT EXISTS idx_contacts_vibes_pending
  ON contacts(vibes_requested_at DESC)
  WHERE vibes_requested_at IS NOT NULL AND can_post_vibes = false;

-- Hoardings the team lists from the console; the app shows the live
-- ones under Offline Marketing → Hoardings. Photos is a list of our own
-- Cloudinary image URLs. Also created on first use by src/lib/hoardings.ts.
CREATE TABLE IF NOT EXISTS hoardings (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  title TEXT NOT NULL,
  media_type TEXT NOT NULL DEFAULT 'Billboard',
  city TEXT NOT NULL,
  area TEXT NOT NULL,
  address TEXT,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  width_ft NUMERIC,
  height_ft NUMERIC,
  illumination TEXT,
  facing TEXT,
  traffic TEXT,
  price_per_month INTEGER,
  min_months INTEGER,
  availability TEXT NOT NULL DEFAULT 'available',  -- available | booked
  available_from DATE,
  photos JSONB NOT NULL DEFAULT '[]'::jsonb,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'live',              -- live | hidden | pending | rejected
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hoardings_live_city
  ON hoardings(city, area) WHERE status = 'live';

-- Listings Lasan Hub vendors send in. vendor_id is null for the team's
-- own. A vendor's listing starts as status 'pending' and only reaches
-- the app once the team sets it 'live'; 'rejected' carries review_note.
ALTER TABLE hoardings ADD COLUMN IF NOT EXISTS vendor_id TEXT
  REFERENCES influencers(id) ON DELETE CASCADE;
ALTER TABLE hoardings ADD COLUMN IF NOT EXISTS review_note TEXT;
CREATE INDEX IF NOT EXISTS idx_hoardings_vendor
  ON hoardings(vendor_id) WHERE vendor_id IS NOT NULL;

-- Local: the directory of businesses in Lasan Mart's Local tab. One per
-- phone number. Owners list themselves with a verified number; the team
-- can add one for an owner who agreed. Nothing shows until it's 'live'.
-- Also created on first use by src/lib/local.ts.
CREATE TABLE IF NOT EXISTS local_businesses (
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
  status TEXT NOT NULL DEFAULT 'pending',           -- live | hidden | pending | rejected
  review_note TEXT,
  consent_at TIMESTAMPTZ NOT NULL,                  -- when the owner agreed to be public
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_local_businesses_status
  ON local_businesses(status, created_at DESC);
