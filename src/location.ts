// A leading ASCII control (including backspace) can make a geocoder reject
// an otherwise valid name. Keep ordinary spaces in existing cache keys intact.
export function normalizeLocation(value?: string | null): string {
  return (value ?? '').replace(/^ *[\x00-\x1f\x7f][\x00-\x20\x7f]*|^ +$/, '');
}

// Match normalizeLocation for profiles written before ingestion was fixed.
// Compare against the exact clean key: a rejected dirty key is not a verdict
// on the clean address.
export function normalizedLocationSql(column: 'location' | 'gu.location' | 'gu.profile.6'): string {
  return `replaceRegexpOne(${column}, '^ *[[:cntrl:]][[:cntrl:] ]*|^ +$', '')`;
}
