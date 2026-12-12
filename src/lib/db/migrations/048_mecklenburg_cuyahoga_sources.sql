-- Register Mecklenburg County Tax Foreclosure and Cuyahoga County Land Bank
-- in sources(key) so live persistence and observation tracking satisfy FK constraints.
DO $$
BEGIN
  IF to_regclass('sources') IS NOT NULL THEN
    INSERT INTO sources (key, label, tier, color, note, website_url)
    VALUES
      (
        'mecklenburg-tax',
        'Mecklenburg Tax',
        'B',
        '#0284c7',
        'Official Mecklenburg County, NC Tax Foreclosure ArcGIS MapServer',
        'https://tax.mecknc.gov/tax-foreclosure-properties'
      ),
      (
        'cuyahoga-landbank',
        'Cuyahoga Land Bank',
        'B',
        '#0d9488',
        'Official Cuyahoga County Land Bank available property inventory (OH)',
        'https://cuyahogalandbank.org/all-available-properties/'
      )
    ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;
