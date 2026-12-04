-- ==========================================================
-- PROPERTY_CRAWL — Production PostgreSQL & PostGIS Schema
-- ==========================================================

-- Enable PostGIS and UUID extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "postgis";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- 1. Verified Sources Registry Table
CREATE TABLE IF NOT EXISTS sources (
    key VARCHAR(32) PRIMARY KEY,
    label VARCHAR(128) NOT NULL,
    tier CHAR(1) NOT NULL CHECK (tier IN ('A', 'B')),
    color VARCHAR(16) NOT NULL,
    note TEXT NOT NULL,
    website_url TEXT,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Seed the 15 verified sources into PostgreSQL
INSERT INTO sources (key, label, tier, color, note, website_url) VALUES
  ('servicelink', 'Public Auction Network', 'B', '#0369a1', 'Public auction listings; sale status and terms require confirmation', 'https://www.servicelinkauction.com'),
  ('sheriff', 'Sheriff Sale', 'B', '#0f766e', 'Foreclosure sale notice published under state law', 'https://www.cuyahogasheriff.org'),
  ('trustee', 'Trustee''s Sale', 'B', '#0ea5e9', 'Non-judicial foreclosure auction', 'https://www.clarkcountynv.gov'),
  ('hud', 'HUD Home', 'A', '#1d4ed8', 'hudhomestore.gov — owner-occupant window applies', 'https://www.hudhomestore.gov'),
  ('fannie', 'Fannie Mae REO', 'A', '#2563eb', 'homepath.com — First Look window', 'https://www.homepath.com'),
  ('freddie', 'Freddie Mac REO', 'A', '#1e40af', 'homesteps.com', 'https://www.homesteps.com'),
  ('usda', 'USDA RD/FSA REO', 'A', '#3b82f6', 'resales.usda.gov', 'https://www.resales.usda.gov'),
  ('va', 'VA REO', 'A', '#0e7490', 'vrmproperties.com', 'https://vrmproperties.com'),
  ('irs', 'IRS Seized', 'A', '#b45309', 'irsauctions.gov — email subscribe', 'https://www.irsauctions.gov'),
  ('treasury', 'Treasury Forfeiture', 'A', '#c2410c', 'CWS Marketing contractor', 'https://www.treasury.gov/auctions/treasury/rp/realprop.shtml'),
  ('marshals', 'US Marshals', 'A', '#a16207', 'RealLook.com / Gaston & Sheehan', 'https://www.usmarshals.gov'),
  ('gsa', 'GSA Surplus', 'A', '#92400e', 'realestatesales.gov', 'https://realestatesales.gov'),
  ('landbank', 'Land Bank', 'B', '#059669', 'landbanksearch.com — 70+ county land bank aggregator', 'https://www.landbanksearch.com'),
  ('fdic', 'FDIC REO', 'A', '#1e3a8a', 'sales.fdic.gov — Closed sales & receivership assets', 'https://sales.fdic.gov'),
  ('civilview', 'CivilView Sheriff', 'B', '#0f766e', 'salesweb.civilview.com — Tyler Technologies docket', 'https://salesweb.civilview.com'),
  ('bid4assets', 'Bid4Assets', 'B', '#7c3aed', 'bid4assets.com — County sheriff & tax auctions', 'https://www.bid4assets.com'),
  -- Discovery-only evidence sources. Their collector adapters are registered and
  -- they have produced observed records, but neither has been promoted out of
  -- DISCOVERY_ONLY, so the note says so rather than implying a live listing feed.
  ('fl-dor-cadastral', 'FL DOR Statewide Cadastral', 'B', '#047857', 'Florida DOR statewide cadastral parcels (ArcGIS REST); DISCOVERY_ONLY - parcel screening evidence, not a sale listing or a survey', 'https://services9.arcgis.com/Gh9awoU677aKree0/arcgis/rest/services/Florida_Statewide_Cadastral/FeatureServer/0'),
  ('courtlistener', 'CourtListener / RECAP', 'B', '#4338ca', 'courtlistener.com / RECAP docket archive; DISCOVERY_ONLY - a filing is not a sale', 'https://www.courtlistener.com'),
  ('detroit-dlba', 'Detroit Land Bank', 'B', '#059669', 'Official Detroit Land Bank Authority ArcGIS Open Data (actively for-sale properties)', 'https://buildingdetroit.org'),
  ('mecklenburg-tax', 'Mecklenburg Tax', 'B', '#0284c7', 'Official Mecklenburg County, NC Tax Foreclosure ArcGIS MapServer', 'https://tax.mecknc.gov/tax-foreclosure-properties'),
  ('cuyahoga-landbank', 'Cuyahoga Land Bank', 'B', '#0d9488', 'Official Cuyahoga County Land Bank available property inventory (OH)', 'https://cuyahogalandbank.org/all-available-properties/')
ON CONFLICT (key) DO NOTHING;

-- 2. Property Listings Table
CREATE TABLE IF NOT EXISTS listings (
    id TEXT PRIMARY KEY,
    source_key VARCHAR(32) NOT NULL REFERENCES sources(key) ON DELETE RESTRICT,
    state VARCHAR(2) NOT NULL,
    county VARCHAR(64),
    city VARCHAR(64),
    zip VARCHAR(10),
    address TEXT NOT NULL,
    latitude DOUBLE PRECISION,
    longitude DOUBLE PRECISION,
    geog GEOGRAPHY(Point, 4326),
    beds INT,
    baths NUMERIC(4, 1),
    sqft INT,
    year_built INT,
    prop_type VARCHAR(64),
    opening_bid NUMERIC(14, 2),
    initial_opening_bid NUMERIC(14, 2),
    peak_opening_bid NUMERIC(14, 2),
    est_low NUMERIC(14, 2),
    est_high NUMERIC(14, 2),
    assessed_value NUMERIC(14, 2),
    mid_value NUMERIC(14, 2) GENERATED ALWAYS AS (
      CASE
        WHEN est_low IS NULL OR est_high IS NULL OR est_low <= 0 OR est_high < est_low THEN NULL
        ELSE (est_low + est_high) / 2
      END
    ) STORED,
    deal_score INT CHECK (deal_score BETWEEN 1 AND 99),
    triage_priority INT CHECK (triage_priority BETWEEN 0 AND 99),
    triage_priority_refreshed_at TIMESTAMPTZ,
    equity_spread NUMERIC(14, 2) GENERATED ALWAYS AS (
      CASE
        WHEN est_low IS NULL OR est_high IS NULL OR opening_bid IS NULL
          OR est_low <= 0 OR est_high < est_low OR opening_bid <= 0 THEN NULL
        ELSE GREATEST(0, ((est_low + est_high) / 2) - opening_bid)
      END
    ) STORED,
    sale_date DATE,
    -- Party names are free-form legal text. CivilView defendant strings list
    -- every heir and successor and run past 800 characters; VARCHAR(255)
    -- rejected real observed records. See migration 017_party_names_text.sql.
    plaintiff TEXT,
    defendant TEXT,
    judgment_amount NUMERIC(14, 2),
    attorney TEXT,
    occupancy TEXT,
    deposit_terms TEXT,
    photo_url TEXT,
    images TEXT[],
    source_url TEXT,
    raw_notice TEXT,
    provenance JSONB,
    source_observed_at TIMESTAMPTZ,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    price NUMERIC(14, 2),
    listing_date DATE,
    redemption_days INT,
    redemption_warning TEXT,
    senior_lien_risk VARCHAR(16),
    senior_lien_warning TEXT,
    cash_to_close NUMERIC(14, 2),
    cash_to_close_details JSONB CONSTRAINT chk_listings_cash_to_close_details_bounded CHECK (
      cash_to_close_details IS NULL OR (
        jsonb_typeof(cash_to_close_details) = 'object'
        AND octet_length(cash_to_close_details::text) <= 65536
      )
    ),
    auction_program TEXT,
    lifecycle_status TEXT,
    transaction_outcome TEXT,
    -- Absence of an explicit document inventory is unknown, not an observed
    -- empty inventory, so this is nullable and has no default. client.js derives
    -- NULL when a record carries no document array and no explicit boolean, and
    -- the INSERT names this column. Matches migration 010_discovery_evidence.sql;
    -- a NOT NULL here made any such upsert fail on a schema.sql-only bootstrap
    -- (docker-compose.yml mounts this file into docker-entrypoint-initdb.d).
    has_documents BOOLEAN,
    parcel_key TEXT,
    catch_summary TEXT,
    status VARCHAR(32) NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'active', 'pending', 'sold', 'closed', 'cancelled', 'scheduled', 'STAYED_BANKRUPTCY', 'ADJOURNED', 'ACTIVE_SCHEDULED', 'POSTPONED', 'STAYED', 'WITHDRAWN', 'postponed', 'stayed', 'adjourned')),
    discovery_terminal BOOLEAN NOT NULL DEFAULT FALSE,
    discovery_action_tier SMALLINT NOT NULL DEFAULT 0,
    discovery_is_live BOOLEAN NOT NULL DEFAULT FALSE,
    discovery_program TEXT,
    discovery_search_text TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Saved Deals & User Alerts Table
CREATE TABLE IF NOT EXISTS saved_deals (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id VARCHAR(128) NOT NULL,
    listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    notes TEXT,
    pipeline_stage VARCHAR(32) NOT NULL DEFAULT 'triage',
    is_alert_enabled BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, listing_id)
);

-- 4. Listing Price History
--
-- One row per (listing_id, observed_at) snapshot. The price-drop
-- detector reads the most-recent prior snapshot to decide whether
-- the current opening_bid is lower than what the listing had before.
-- Snapshots are upserted (idempotent on listing_id + source_observed_at)
-- so re-running the same scrape doesn't create duplicate history rows.
CREATE TABLE IF NOT EXISTS listing_history (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    source_observed_at TIMESTAMPTZ NOT NULL,
    opening_bid NUMERIC(14, 2),
    mid NUMERIC(14, 2),
    deal_score NUMERIC(5, 2),
    source VARCHAR(64),
    recorded_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(listing_id, source_observed_at)
);

-- 5. Saved Searches & Alert History
--
-- A saved search is a filter the user wants to be notified about. The
-- filters are stored as a JSONB blob so the alerts engine can interpret
-- them with the same predicate as live-ingestion filtering.
-- alert_matches records every (search, listing) pair the engine flagged
-- so we can show "you have 3 unread matches" without re-running.
CREATE TABLE IF NOT EXISTS saved_searches (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id VARCHAR(128) NOT NULL,
    label VARCHAR(120),
    filters JSONB NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    last_run_at TIMESTAMPTZ,
    last_match_count INT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS alert_matches (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    search_id UUID NOT NULL REFERENCES saved_searches(id) ON DELETE CASCADE,
    user_id VARCHAR(128) NOT NULL,
    listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    matched_at TIMESTAMPTZ DEFAULT NOW(),
    read_at TIMESTAMPTZ,
    UNIQUE(search_id, listing_id)
);

-- 5. AI Deal Analysis & Notice Cache Table
CREATE TABLE IF NOT EXISTS ai_cache (
    content_hash VARCHAR(64) PRIMARY KEY,
    prompt_type VARCHAR(32) NOT NULL,
    model_used VARCHAR(64) NOT NULL,
    input_tokens INT NOT NULL,
    output_tokens INT NOT NULL,
    cost_usd NUMERIC(10, 6) NOT NULL,
    response_text TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 5. Audit & Ingestion Logs Table
CREATE TABLE IF NOT EXISTS ingestion_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    source_key VARCHAR(32) REFERENCES sources(key),
    status VARCHAR(32) NOT NULL,
    items_scraped INT DEFAULT 0,
    items_inserted INT DEFAULT 0,
    items_updated INT DEFAULT 0,
    error_message TEXT,
    duration_ms INT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 6. Source Observations & Snapshot History
CREATE TABLE IF NOT EXISTS source_observations (
    id VARCHAR(64) PRIMARY KEY,
    listing_id TEXT NOT NULL,
    source_key VARCHAR(32) NOT NULL REFERENCES sources(key) ON DELETE CASCADE,
    record_id TEXT NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL,
    opening_bid NUMERIC(14, 2),
    sale_date DATE,
    status VARCHAR(64),
    deposit TEXT,
    address TEXT,
    notice_excerpt TEXT,
    notice_sha256 CHAR(64),
    raw_payload JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Source Observation Run Metadata (migration 027)
-- One row per source: when it last ran, whether it succeeded, how many
-- listings it accepted. Replaces the `runs` object the retired bounded JSON
-- observation store maintained.
CREATE TABLE IF NOT EXISTS source_observation_runs (
    source_key VARCHAR(32) PRIMARY KEY REFERENCES sources(key) ON DELETE CASCADE,
    last_run_at TIMESTAMPTZ NOT NULL,
    last_success_at TIMESTAMPTZ,
    last_non_empty_at TIMESTAMPTZ,
    accepted_count INT NOT NULL DEFAULT 0 CHECK (accepted_count >= 0),
    evidence_count INT NOT NULL DEFAULT 0 CHECK (evidence_count >= 0),
    rejected_count INT NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
    error TEXT,
    duration_ms BIGINT NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
    runs_count INT NOT NULL DEFAULT 0 CHECK (runs_count >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ==========================================================
-- INDEXES FOR MAXIMUM QUERY PERFORMANCE
-- ==========================================================

CREATE INDEX IF NOT EXISTS idx_listings_source ON listings(source_key);
CREATE INDEX IF NOT EXISTS idx_listings_state ON listings(state);
CREATE INDEX IF NOT EXISTS idx_listings_sale_date ON listings(sale_date);
CREATE INDEX IF NOT EXISTS idx_listings_deal_score ON listings(deal_score DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_listings_triage_priority ON listings(triage_priority DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_listings_equity_spread ON listings(equity_spread DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_listings_opening_bid ON listings(opening_bid ASC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_listings_status ON listings(status);
CREATE INDEX IF NOT EXISTS idx_listings_listing_date ON listings(listing_date);
-- GiST spatial index: required for ST_DWithin radius queries to use index scan.
CREATE INDEX IF NOT EXISTS idx_listings_geog ON listings USING GIST(geog);
CREATE INDEX IF NOT EXISTS idx_listings_zip ON listings(zip);
CREATE INDEX IF NOT EXISTS idx_listings_state_city ON listings(state, city);
CREATE INDEX IF NOT EXISTS idx_listings_source_observed ON listings(source_observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_listings_source_key_observed ON listings(source_key, source_observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_listings_has_documents ON listings(has_documents) WHERE has_documents = TRUE;
CREATE INDEX IF NOT EXISTS idx_listings_lat_lng ON listings(latitude, longitude) WHERE latitude IS NOT NULL AND longitude IS NOT NULL;
DROP INDEX IF EXISTS idx_listings_discovery_full_search;
CREATE INDEX IF NOT EXISTS idx_listings_discovery_search_text_trgm ON listings USING GIN (discovery_search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_listings_discovery_source_key_bid ON listings(source_key, opening_bid) WHERE opening_bid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_listings_lower_state_bid ON listings (lower(state), opening_bid ASC NULLS LAST, id ASC);
CREATE INDEX IF NOT EXISTS idx_listings_lower_state_county ON listings (lower(state), lower(county));
CREATE INDEX IF NOT EXISTS idx_listings_catch_summary_null ON listings (id) WHERE catch_summary IS NULL;
CREATE SEQUENCE IF NOT EXISTS discovery_listing_revision_seq START WITH 1;

CREATE OR REPLACE FUNCTION sync_listings_discovery_columns()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.discovery_terminal := coalesce(
    lower(coalesce(NEW.status, '')) IN ('sold', 'closed', 'cancelled', 'canceled', 'ended', 'completed', 'retired', 'withdrawn', 'redeemed', 'dismissed', 'settled', 'discontinued', 'vacated', 'writ expired', 'expired')
    OR lower(coalesce(NEW.lifecycle_status, '')) ~ '(reverted[[:space:]]+to[[:space:]]+(plaintiff|beneficiary)|(purchased|sold)[[:space:]]*[-:][[:space:]]*(3rd|third)[- [:space:]]*party|(purchased|sold)[[:space:]]*[-:][[:space:]]*(plaintiff|beneficiary)|(^|[^a-z0-9])(closed|sold)($|[^a-z0-9])|dismiss|settl|cancel|writ[[:space:]]+expired|(^|[^a-z0-9])expired($|[^a-z0-9])|withdraw|discontinu|redeem|vacat)'
    OR nullif(coalesce(nullif(NEW.transaction_outcome, ''), NEW.provenance->'sourceFacts'->>'transactionOutcome', ''), '') IS NOT NULL
    OR (NEW.provenance IS NOT NULL AND (NEW.provenance ? 'publisherAbsence'))
    OR (NEW.provenance IS NOT NULL AND (NEW.provenance ? 'supersededBy')),
    FALSE
  );
  NEW.discovery_action_tier := (
    (CASE WHEN coalesce(NEW.opening_bid, 0) > 0
      OR (CASE WHEN (NEW.provenance->'sourceFacts'->>'upsetPrice') ~ '^[0-9]+([.][0-9]+)?$' THEN (NEW.provenance->'sourceFacts'->>'upsetPrice')::numeric ELSE 0 END) > 0
      OR (CASE WHEN (NEW.provenance->'sourceFacts'->'approximateUpsetPrice'->>'amount') ~ '^[0-9]+([.][0-9]+)?$' THEN (NEW.provenance->'sourceFacts'->'approximateUpsetPrice'->>'amount')::numeric ELSE 0 END) > 0
      OR (NEW.provenance->'derivedFields'->'assessorRoll'->'parcel') IS NOT NULL
      THEN 2 ELSE 0 END)
    + (CASE WHEN NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL THEN 1 ELSE 0 END)
  )::smallint;
  NEW.discovery_is_live := coalesce((NEW.provenance->>'origin') IN ('live', 'email_notice'), FALSE);
  NEW.discovery_program := nullif(coalesce(NEW.auction_program, NEW.provenance->'sourceFacts'->>'auctionProgram'), '');
  NEW.discovery_search_text := (
    coalesce(NEW.id, '') || ' ' ||
    coalesce(NEW.address, '') || ' ' ||
    coalesce(NEW.city, '') || ' ' ||
    coalesce(NEW.county, '') || ' ' ||
    coalesce(NEW.source_key, '') || ' ' ||
    coalesce(NEW.auction_program, NEW.provenance->'sourceFacts'->>'auctionProgram', '') || ' ' ||
    coalesce(NEW.provenance->>'recordId', '')
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS listings_sync_discovery_columns ON listings;
CREATE TRIGGER listings_sync_discovery_columns
BEFORE INSERT OR UPDATE ON listings
FOR EACH ROW EXECUTE FUNCTION sync_listings_discovery_columns();
CREATE INDEX IF NOT EXISTS idx_saved_deals_user ON saved_deals(user_id);
CREATE INDEX IF NOT EXISTS idx_saved_deals_listing ON saved_deals(listing_id);
CREATE INDEX IF NOT EXISTS idx_saved_searches_user ON saved_searches(user_id);
CREATE INDEX IF NOT EXISTS idx_alert_matches_user_unread ON alert_matches(user_id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_alert_matches_listing ON alert_matches(listing_id);
CREATE INDEX IF NOT EXISTS idx_listing_history_listing ON listing_history(listing_id, source_observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_listing_history_recorded ON listing_history(recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_listing_history_listing_id_only ON listing_history(listing_id);
CREATE INDEX IF NOT EXISTS idx_source_observations_listing_observed ON source_observations(listing_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_source_observations_source_record ON source_observations(source_key, record_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_source_observations_observed_at ON source_observations(observed_at DESC);

-- ==========================================================
-- Migration 002: Spatial Radius Search Function
-- ==========================================================

CREATE OR REPLACE FUNCTION find_listings_within_radius(
    p_lat DOUBLE PRECISION,
    p_lng DOUBLE PRECISION,
    p_radius_meters DOUBLE PRECISION DEFAULT 50000
)
RETURNS TABLE (
    id VARCHAR(64),
    address TEXT,
    city VARCHAR(64),
    state VARCHAR(2),
    distance_meters DOUBLE PRECISION,
    opening_bid NUMERIC(14, 2),
    deal_score INT,
    sale_date DATE
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    SELECT
        l.id,
        l.address,
        l.city,
        l.state,
        ST_Distance(l.geog, ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography) AS distance_meters,
        l.opening_bid,
        l.deal_score,
        l.sale_date
    FROM listings l
    WHERE ST_DWithin(l.geog, ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography, p_radius_meters)
    ORDER BY distance_meters ASC;
END;
$$;

-- ==========================================================
-- Document content review (operator workspace)
-- ==========================================================
-- Durable review decisions when PostgreSQL is configured. The file store
-- under .cache remains the $0/demo fallback.

CREATE TABLE IF NOT EXISTS document_reviews (
  id TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL,
  document_index INTEGER,
  document_url TEXT,
  status TEXT NOT NULL,
  notes TEXT,
  reviewer TEXT,
  reviewed_at TIMESTAMPTZ,
  revision INTEGER NOT NULL DEFAULT 1,
  prior_status TEXT,
  extracted_at TIMESTAMPTZ,
  content_hash TEXT,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_document_reviews_listing ON document_reviews(listing_id);
CREATE INDEX IF NOT EXISTS idx_document_reviews_status ON document_reviews(status);

-- ==========================================================
-- Member accounts and Stripe webhook idempotency
-- ==========================================================

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE CHECK (char_length(email) <= 254),
  stripe_customer_id TEXT UNIQUE,
  subscription_id TEXT,
  subscription_status TEXT,
  current_period_end TIMESTAMPTZ,
  billing_tier TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS account_login_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS stripe_webhook_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ==========================================================
-- Multi-tenant ACID Research Cases
-- ==========================================================

CREATE TABLE IF NOT EXISTS research_cases (
  id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  identity_key TEXT NOT NULL,
  listing_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('inbox', 'pursue', 'pass')),
  payload JSONB NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_id, id),
  UNIQUE (owner_id, identity_key)
);

CREATE INDEX IF NOT EXISTS idx_research_cases_owner_updated
  ON research_cases (owner_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_research_cases_owner_state
  ON research_cases (owner_id, state);

-- ==========================================================
-- Materialized Views (Scale Aggregations)
-- ==========================================================

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_neighborhood_stats AS
WITH base AS (
  SELECT
    zip,
    state,
    city,
    opening_bid,
    est_low,
    est_high,
    sqft,
    deal_score,
    source_key,
    coalesce(prop_type, 'Unknown') AS prop_type,
    source_observed_at
  FROM listings
  WHERE (status IN ('active', 'scheduled', 'pending', 'unknown') OR status IS NULL)
    AND NOT COALESCE(discovery_terminal, FALSE)
    AND source_observed_at IS NOT NULL
    AND source_observed_at >= (NOW() - INTERVAL '365 days')
),
zip_counts AS (
  SELECT
    'zip'::text AS kind,
    SUBSTRING(TRIM(zip) FROM 1 FOR 5)::text AS key,
    SUBSTRING(TRIM(zip) FROM 1 FOR 5)::text AS label,
    MAX(state)::text AS state,
    COUNT(*)::int AS count,
    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY opening_bid) FILTER (WHERE opening_bid > 0)::float8 AS "medianOpeningBid",
    AVG(opening_bid) FILTER (WHERE opening_bid > 0)::float8 AS "meanOpeningBid",
    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY sqft) FILTER (WHERE sqft > 0)::float8 AS "medianSqft",
    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY deal_score) FILTER (WHERE opening_bid > 0 AND est_low > 0 AND est_high >= est_low AND deal_score IS NOT NULL)::float8 AS "medianDealScore",
    PERCENTILE_CONT(0.5) WITHIN GROUP (
      ORDER BY (1.0 - (opening_bid / ((est_low + est_high) / 2.0)))
    ) FILTER (WHERE est_low > 0 AND est_high >= est_low AND opening_bid > 0)::float8 AS "medianDiscount",
    jsonb_object_agg(source_key, src_count) FILTER (WHERE source_key IS NOT NULL) AS sources,
    jsonb_object_agg(prop_type, pt_count) AS prop_types
  FROM (
    SELECT
      b.*,
      COUNT(*) OVER (PARTITION BY SUBSTRING(TRIM(zip) FROM 1 FOR 5), source_key) AS src_count,
      COUNT(*) OVER (PARTITION BY SUBSTRING(TRIM(zip) FROM 1 FOR 5), prop_type) AS pt_count
    FROM base b
    WHERE zip IS NOT NULL AND TRIM(zip) != ''
  ) s
  GROUP BY SUBSTRING(TRIM(zip) FROM 1 FOR 5)
),
city_counts AS (
  SELECT
    'city'::text AS kind,
    (UPPER(TRIM(state)) || '::' || LOWER(TRIM(city)))::text AS key,
    (LOWER(TRIM(city)) || ', ' || UPPER(TRIM(state)))::text AS label,
    UPPER(TRIM(state))::text AS state,
    COUNT(*)::int AS count,
    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY opening_bid) FILTER (WHERE opening_bid > 0)::float8 AS "medianOpeningBid",
    AVG(opening_bid) FILTER (WHERE opening_bid > 0)::float8 AS "meanOpeningBid",
    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY sqft) FILTER (WHERE sqft > 0)::float8 AS "medianSqft",
    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY deal_score) FILTER (WHERE opening_bid > 0 AND est_low > 0 AND est_high >= est_low AND deal_score IS NOT NULL)::float8 AS "medianDealScore",
    PERCENTILE_CONT(0.5) WITHIN GROUP (
      ORDER BY (1.0 - (opening_bid / ((est_low + est_high) / 2.0)))
    ) FILTER (WHERE est_low > 0 AND est_high >= est_low AND opening_bid > 0)::float8 AS "medianDiscount",
    jsonb_object_agg(source_key, src_count) FILTER (WHERE source_key IS NOT NULL) AS sources,
    jsonb_object_agg(prop_type, pt_count) AS prop_types
  FROM (
    SELECT
      b.*,
      COUNT(*) OVER (PARTITION BY UPPER(TRIM(state)), LOWER(TRIM(city)), source_key) AS src_count,
      COUNT(*) OVER (PARTITION BY UPPER(TRIM(state)), LOWER(TRIM(city)), prop_type) AS pt_count
    FROM base b
    WHERE (zip IS NULL OR TRIM(zip) = '')
      AND city IS NOT NULL AND TRIM(city) != ''
      AND state IS NOT NULL AND TRIM(state) != ''
  ) c
  GROUP BY UPPER(TRIM(state)), LOWER(TRIM(city))
)
SELECT * FROM zip_counts
UNION ALL
SELECT * FROM city_counts;

CREATE UNIQUE INDEX IF NOT EXISTS idx_mv_neighborhood_stats_key ON mv_neighborhood_stats(kind, key);
CREATE INDEX IF NOT EXISTS idx_mv_neighborhood_stats_state ON mv_neighborhood_stats(state);
CREATE INDEX IF NOT EXISTS idx_mv_neighborhood_stats_count_label ON mv_neighborhood_stats(count DESC, label ASC);
CREATE INDEX IF NOT EXISTS idx_listings_state_parcel_key ON listings(state, parcel_key) WHERE parcel_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS source_observations_archive (
    id VARCHAR(64) PRIMARY KEY,
    listing_id TEXT NOT NULL,
    source_key VARCHAR(32) NOT NULL,
    record_id TEXT NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL,
    opening_bid NUMERIC(14, 2),
    sale_date DATE,
    status VARCHAR(64),
    deposit TEXT,
    notice_sha256 CHAR(64),
    archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_source_observations_archive_listing_obs
    ON source_observations_archive(listing_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_source_observations_archive_archived_at
    ON source_observations_archive(archived_at);

CREATE TABLE IF NOT EXISTS durable_kv_cache (
    namespace VARCHAR(64) NOT NULL,
    cache_key TEXT NOT NULL,
    payload JSONB NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (namespace, cache_key)
);

CREATE INDEX IF NOT EXISTS idx_durable_kv_cache_expires
    ON durable_kv_cache(expires_at);

CREATE TABLE IF NOT EXISTS ai_spend_ledger (
    id BIGSERIAL PRIMARY KEY,
    provider VARCHAR(64) NOT NULL,
    model VARCHAR(128) NOT NULL,
    route VARCHAR(64),
    input_tokens INT NOT NULL DEFAULT 0,
    output_tokens INT NOT NULL DEFAULT 0,
    cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_spend_ledger_recorded_at
    ON ai_spend_ledger(recorded_at DESC);

CREATE TABLE IF NOT EXISTS source_intake_records (
    id VARCHAR(64) PRIMARY KEY,
    source_id VARCHAR(64) NOT NULL,
    source_url TEXT NOT NULL,
    kind VARCHAR(16) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'needs_review',
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    record_json JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_source_intake_records_source_submitted
    ON source_intake_records(source_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS form_submissions (
    id BIGSERIAL PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('contact', 'newsletter')),
    name TEXT,
    email TEXT,
    company TEXT,
    message TEXT,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_form_submissions_kind_received
    ON form_submissions (kind, received_at DESC);

CREATE TABLE IF NOT EXISTS newsletter_subscribers (
    email TEXT PRIMARY KEY,
    subscribed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
