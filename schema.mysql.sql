-- MySQL translation of schema.sql (the Supabase/Postgres schema).
-- Run once against an empty database (auto-applied by docker-compose.mysql.yml's
-- /docker-entrypoint-initdb.d mount on first container start).
--
-- Translation notes vs. the Postgres original:
-- - Postgres lets any TEXT column be a PRIMARY KEY or plain index target. MySQL requires a
--   key length on TEXT/BLOB columns used in a key, so every column that is a PRIMARY KEY or
--   appears in a CREATE INDEX below is VARCHAR(255) instead of TEXT. Every other column stays
--   TEXT, matching the original "store everything as a string" design.
-- - SERIAL -> INT AUTO_INCREMENT (MySQL's equivalent).
-- - MySQL never allows a literal DEFAULT on TEXT/BLOB/GEOMETRY/JSON columns (confirmed against
--   a live mysql:8.0 container — error 1101). Since 8.0.13 it does allow an *expression*
--   default, so every `TEXT DEFAULT ''` below is `TEXT DEFAULT ('')` (parens make it an
--   expression, not a literal) to get the same effective behavior.
-- - `sessions` dropped `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` with no replacement: MySQL
--   has no row-level security equivalent. Access control for this table must instead rely
--   entirely on the app's MySQL user having exclusive access to it (no other MySQL user/role
--   should be granted SELECT/UPDATE on `sessions`) — this is a real, intentional behavior
--   change from the Postgres original, not an oversight.
-- - `key` (in `properties`) is a MySQL reserved word, so it's backtick-quoted here and must be
--   backtick-quoted in any raw SQL that touches it.

CREATE TABLE IF NOT EXISTS sellers (
  id VARCHAR(255) PRIMARY KEY,
  name TEXT DEFAULT (''),
  created_at TEXT DEFAULT (''),
  site_address TEXT DEFAULT (''),
  site_postal_code TEXT DEFAULT (''),
  pin_salt TEXT DEFAULT (''),
  pin_hash TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS affiliates (
  id VARCHAR(255) PRIMARY KEY,
  name TEXT DEFAULT (''),
  created_at TEXT DEFAULT (''),
  phone TEXT DEFAULT (''),
  shipping_address TEXT DEFAULT (''),
  shipping_postal_code TEXT DEFAULT (''),
  telegram TEXT DEFAULT (''),
  pin_salt TEXT DEFAULT (''),
  pin_hash TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS slots (
  id VARCHAR(255) PRIMARY KEY,
  seller_id TEXT DEFAULT (''),
  seller_name TEXT DEFAULT (''),
  date TEXT DEFAULT (''),
  start_time TEXT DEFAULT (''),
  end_time TEXT DEFAULT (''),
  description TEXT DEFAULT (''),
  created_at TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bookings (
  id VARCHAR(255) PRIMARY KEY,
  slot_id TEXT DEFAULT (''),
  seller_id TEXT DEFAULT (''),
  seller_name TEXT DEFAULT (''),
  affiliate_id TEXT DEFAULT (''),
  affiliate_name TEXT DEFAULT (''),
  date TEXT DEFAULT (''),
  start_time TEXT DEFAULT (''),
  end_time TEXT DEFAULT (''),
  booked_at TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS brand_applications (
  id VARCHAR(255) PRIMARY KEY,
  brand_id TEXT DEFAULT (''),
  brand_name TEXT DEFAULT (''),
  shop_id VARCHAR(255) DEFAULT '',
  shop_name TEXT DEFAULT (''),
  month VARCHAR(255) DEFAULT '',
  stream_count TEXT DEFAULT (''),
  seller_type TEXT DEFAULT (''),
  product_nominations_confirmed TEXT DEFAULT (''),
  num_products_sponsored TEXT DEFAULT (''),
  stream_location TEXT DEFAULT (''),
  has_package_activation TEXT DEFAULT (''),
  preferred_date TEXT DEFAULT (''),
  seller_site_required TEXT DEFAULT (''),
  ams_commission TEXT DEFAULT (''),
  bundle_deals_agreed TEXT DEFAULT (''),
  voucher_tier TEXT DEFAULT (''),
  creator_assignment_agreed TEXT DEFAULT (''),
  seller_pic_name TEXT DEFAULT (''),
  seller_pic_mobile TEXT DEFAULT (''),
  seller_pic_email TEXT DEFAULT (''),
  status VARCHAR(255) DEFAULT '',
  created_at TEXT DEFAULT (''),
  livestream_brief TEXT DEFAULT (''),
  seller_site_address TEXT DEFAULT (''),
  cancel_reason TEXT DEFAULT (''),
  cancelled_at TEXT DEFAULT (''),
  brand_activation_type TEXT DEFAULT (''),
  rejected_at TEXT DEFAULT (''),
  rejection_reason TEXT DEFAULT (''),
  seller_site_timeslots TEXT DEFAULT (''),
  seller_site_postal_code TEXT DEFAULT (''),
  seller_pdpa_consent_given TEXT DEFAULT (''),
  loaned_product_return_costs_agreed TEXT DEFAULT (''),
  is_paused TEXT DEFAULT (''),
  approved_at TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE INDEX idx_brand_applications_shop_id ON brand_applications(shop_id);
CREATE INDEX idx_brand_applications_month ON brand_applications(month);
CREATE INDEX idx_brand_applications_status ON brand_applications(status);

CREATE TABLE IF NOT EXISTS creator_applications (
  id VARCHAR(255) PRIMARY KEY,
  creator_id VARCHAR(255) DEFAULT '',
  creator_name TEXT DEFAULT (''),
  brand_application_id VARCHAR(255) DEFAULT '',
  brand_name TEXT DEFAULT (''),
  shop_name TEXT DEFAULT (''),
  stream_date VARCHAR(255) DEFAULT '',
  stream_time TEXT DEFAULT (''),
  stream_end_date TEXT DEFAULT (''),
  stream_end_time TEXT DEFAULT (''),
  affiliate_username TEXT DEFAULT (''),
  phone TEXT DEFAULT (''),
  telegram TEXT DEFAULT (''),
  shipping_address TEXT DEFAULT (''),
  willing_to_travel TEXT DEFAULT (''),
  status VARCHAR(255) DEFAULT '',
  created_at TEXT DEFAULT (''),
  sample_sent_at TEXT DEFAULT (''),
  sample_received_at TEXT DEFAULT (''),
  has_samples TEXT DEFAULT (''),
  cancel_reason TEXT DEFAULT (''),
  cancelled_at TEXT DEFAULT (''),
  courier TEXT DEFAULT (''),
  tracking_id TEXT DEFAULT (''),
  rejected_at TEXT DEFAULT (''),
  rejection_reason TEXT DEFAULT (''),
  delivery_instructions TEXT DEFAULT (''),
  shipping_postal_code TEXT DEFAULT (''),
  shipping_recipient_name TEXT DEFAULT (''),
  reminder1d_telegram_sent_at TEXT DEFAULT (''),
  approved_at TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE INDEX idx_creator_applications_brand_application_id ON creator_applications(brand_application_id);
CREATE INDEX idx_creator_applications_creator_id ON creator_applications(creator_id);
CREATE INDEX idx_creator_applications_stream_date ON creator_applications(stream_date);
CREATE INDEX idx_creator_applications_status ON creator_applications(status);

CREATE TABLE IF NOT EXISTS reschedule_history (
  id INT AUTO_INCREMENT PRIMARY KEY,
  creator_application_id VARCHAR(255) DEFAULT '',
  old_stream_date TEXT DEFAULT (''),
  old_stream_time TEXT DEFAULT (''),
  old_stream_end_date TEXT DEFAULT (''),
  old_stream_end_time TEXT DEFAULT (''),
  new_stream_date TEXT DEFAULT (''),
  new_stream_time TEXT DEFAULT (''),
  new_stream_end_date TEXT DEFAULT (''),
  new_stream_end_time TEXT DEFAULT (''),
  reschedule_reason_code TEXT DEFAULT (''),
  reschedule_reason_desc TEXT DEFAULT (''),
  rescheduled_at TEXT DEFAULT (''),
  status TEXT DEFAULT (''),
  rejection_reason TEXT DEFAULT (''),
  responded_at TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE INDEX idx_reschedule_history_creator_application_id ON reschedule_history(creator_application_id);

CREATE TABLE IF NOT EXISTS telegram_users (
  username VARCHAR(255) PRIMARY KEY,
  chat_id TEXT DEFAULT (''),
  updated_at TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS internal_team (
  id VARCHAR(255) PRIMARY KEY,
  email TEXT DEFAULT (''),
  created_at TEXT DEFAULT (''),
  -- BOOLEAN is a MySQL alias for TINYINT(1). Note: mysql2 returns this as a 0/1 JS number, not
  -- true/false like Supabase does — fine for every current truthy-check usage, but not for a
  -- strict `=== true` comparison if one is ever added.
  send_notif BOOLEAN DEFAULT false
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS business_mapping_values (
  id INT AUTO_INCREMENT PRIMARY KEY,
  type TEXT DEFAULT (''),
  code TEXT DEFAULT (''),
  description TEXT DEFAULT (''),
  active TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS managed_sellers (
  shop_id VARCHAR(255) PRIMARY KEY,
  rm_email TEXT DEFAULT (''),
  cluster TEXT DEFAULT (''),
  category TEXT DEFAULT (''),
  username TEXT DEFAULT (''),
  shop_name TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS managed_affiliates (
  affiliate_id VARCHAR(255) PRIMARY KEY,
  affiliate_name TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Used to replace Apps Script PropertiesService (Telegram dedup, sample message IDs)
CREATE TABLE IF NOT EXISTS properties (
  `key` VARCHAR(255) PRIMARY KEY,
  value TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Real per-account login sessions (replaces trusting unverified id params from the client).
-- Minted on validatePin/validateInternalLogin success; checked on every other action.
-- No RLS equivalent in MySQL — see the file header note. Access control here relies on the
-- app's MySQL user being the only grantee on this table.
CREATE TABLE IF NOT EXISTS sessions (
  token VARCHAR(255) PRIMARY KEY,
  role VARCHAR(255) NOT NULL,
  identity VARCHAR(255) NOT NULL,
  created_at TEXT DEFAULT (''),
  expires_at TEXT DEFAULT ('')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE INDEX idx_sessions_role_identity ON sessions(role, identity);
