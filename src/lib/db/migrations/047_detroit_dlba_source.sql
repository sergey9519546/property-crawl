-- Migration 047: Register Detroit Land Bank Authority (detroit-dlba) in sources table
DO $$
BEGIN
  IF to_regclass('sources') IS NOT NULL THEN
    INSERT INTO sources (key, label, tier, color, note, website_url)
    VALUES (
      'detroit-dlba',
      'Detroit Land Bank',
      'B',
      '#059669',
      'Official Detroit Land Bank Authority ArcGIS Open Data (actively for-sale properties)',
      'https://buildingdetroit.org'
    )
    ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;
