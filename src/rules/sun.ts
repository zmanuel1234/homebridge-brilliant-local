// Sunrise and sunset for the motion rules, worked out on the Pi: no internet, no cloud. The sun's
// height above the horizon comes from the NOAA solar position formulas; "dark" means the sun is
// below the horizon the way sunrise and sunset tables count it (its upper edge at the horizon,
// with the usual allowance for the air bending the light). Using the sun's height instead of
// sunrise and sunset times means there is no day boundary, time zone or polar-day special case.
//
// Where the Pi is comes from its time zone: the system's zone table (zone.tab) lists a reference
// point for each zone, which is within a degree or so of anywhere in that zone, plenty for a hall light.

export interface Place {
  lat: number;
  lon: number;
}

const RAD = Math.PI / 180;
/** The sun's centre is this far below the horizon at sunrise and sunset (its radius and the refraction of the air). */
export const SUN_HORIZON_DEGREES = -0.833;

/** The sun's height above the horizon, in degrees, at a moment (milliseconds since 1970) and place. */
export function sunElevation(ms: number, place: Place): number {
  const jd = ms / 86_400_000 + 2440587.5;
  const c = (jd - 2451545.0) / 36525;
  const l0 = (280.46646 + c * (36000.76983 + c * 0.0003032)) % 360;
  const m = 357.52911 + c * (35999.05029 - 0.0001537 * c);
  const e = 0.016708634 - c * (0.000042037 + 0.0000001267 * c);
  const centre =
    Math.sin(m * RAD) * (1.914602 - c * (0.004817 + 0.000014 * c)) +
    Math.sin(2 * m * RAD) * (0.019993 - 0.000101 * c) +
    Math.sin(3 * m * RAD) * 0.000289;
  const omega = 125.04 - 1934.136 * c;
  const lambda = l0 + centre - 0.00569 - 0.00478 * Math.sin(omega * RAD);
  const epsilon =
    23 + (26 + (21.448 - c * (46.815 + c * (0.00059 - c * 0.001813))) / 60) / 60 + 0.00256 * Math.cos(omega * RAD);
  const declination = Math.asin(Math.sin(epsilon * RAD) * Math.sin(lambda * RAD)) / RAD;
  const y = Math.tan((epsilon / 2) * RAD) ** 2;
  const equationOfTime =
    4 *
    (y * Math.sin(2 * l0 * RAD) -
      2 * e * Math.sin(m * RAD) +
      4 * e * y * Math.sin(m * RAD) * Math.cos(2 * l0 * RAD) -
      0.5 * y * y * Math.sin(4 * l0 * RAD) -
      1.25 * e * e * Math.sin(2 * m * RAD)) /
    RAD;
  // Minutes since midnight UTC.
  const utcMinutes = (((ms / 60_000) % 1440) + 1440) % 1440;
  const trueSolarTime = (((utcMinutes + equationOfTime + 4 * place.lon) % 1440) + 1440) % 1440;
  const hourAngle = trueSolarTime / 4 - 180;
  const cosZenith =
    Math.sin(place.lat * RAD) * Math.sin(declination * RAD) +
    Math.cos(place.lat * RAD) * Math.cos(declination * RAD) * Math.cos(hourAngle * RAD);
  return 90 - Math.acos(Math.max(-1, Math.min(1, cosZenith))) / RAD;
}

/** True from sunset to sunrise. */
export function isDark(ms: number, place: Place): boolean {
  return sunElevation(ms, place) < SUN_HORIZON_DEGREES;
}

/**
 * The first sunrise and sunset after `fromMs`, within 24 hours (null when the sun doesn't
 * rise or set in that time, as in polar summer or winter). Found by stepping a minute at a time.
 */
export function sunEvents(fromMs: number, place: Place): { sunrise: number | null; sunset: number | null } {
  let sunrise: number | null = null;
  let sunset: number | null = null;
  let before = isDark(fromMs, place);
  for (let step = 1; step <= 1440 && (sunrise === null || sunset === null); step++) {
    const at = fromMs + step * 60_000;
    const now = isDark(at, place);
    if (before && !now && sunrise === null) sunrise = at;
    if (!before && now && sunset === null) sunset = at;
    before = now;
  }
  return { sunrise, sunset };
}

/** "+404251-0740023" (ISO 6709, as in zone.tab) to degrees; null when it isn't that. */
export function parseIso6709(text: string): Place | null {
  const match = /^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/.exec(text.trim());
  if (!match) return null;
  const latSign = match[1] === '-' ? -1 : 1;
  const lonSign = match[5] === '-' ? -1 : 1;
  const lat = latSign * (Number(match[2]) + Number(match[3]) / 60 + Number(match[4] ?? 0) / 3600);
  const lon = lonSign * (Number(match[6]) + Number(match[7]) / 60 + Number(match[8] ?? 0) / 3600);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/** The reference point for a time zone, from the text of a zone.tab / zone1970.tab file. */
export function placeFromZoneTab(tab: string, zone: string): Place | null {
  for (const line of tab.split('\n')) {
    if (line.startsWith('#')) continue;
    const cells = line.split('\t');
    if (cells.length >= 3 && cells[2] === zone) return parseIso6709(cells[1]);
  }
  return null;
}

/** The time zone the system is set to, such as "America/New_York" (null when it can't tell). */
export function systemZone(): string | null {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone || null;
  } catch {
    return null;
  }
}

/** Where the Pi is, from its time zone and the zone table; `override` (the settings' own latitude and longitude) wins. */
export function placeFor(
  zone: string | null,
  readTab: (file: string) => string | null,
  override?: Place | null,
): Place | null {
  if (override) return override;
  if (!zone) return null;
  for (const file of ['/usr/share/zoneinfo/zone.tab', '/usr/share/zoneinfo/zone1970.tab']) {
    const tab = readTab(file);
    const place = tab ? placeFromZoneTab(tab, zone) : null;
    if (place) return place;
  }
  return null;
}
