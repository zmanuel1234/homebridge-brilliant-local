// Sunrise and sunset for the motion rules: checked against published tables for New York City.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isDark, parseIso6709, placeFor, placeFromZoneTab, sunElevation, sunEvents } from '../src/rules/sun.js';

const NYC = { lat: 40.7142, lon: -74.0064 };
const minutesApart = (a: number | null, iso: string) => (a === null ? Infinity : Math.abs(a - Date.parse(iso)) / 60_000);

test('sun: sunrise and sunset in New York City on 4 Dec 2026 (published: sunrise about 7:03, sunset 4:28 to 4:30 PM)', () => {
  const { sunrise, sunset } = sunEvents(Date.parse('2026-12-04T05:00:00Z'), NYC); // midnight in New York (EST)
  assert.ok(minutesApart(sunrise, '2026-12-04T12:04:00Z') <= 2, 'sunrise about 07:04 EST');
  assert.ok(minutesApart(sunset, '2026-12-04T21:29:00Z') <= 2, 'sunset about 16:29 EST');
});

test('sun: midsummer and the daylight saving change days', () => {
  const june = sunEvents(Date.parse('2026-06-21T04:00:00Z'), NYC); // midnight EDT
  assert.ok(minutesApart(june.sunrise, '2026-06-21T09:25:00Z') <= 2, 'sunrise about 05:25 EDT');
  assert.ok(minutesApart(june.sunset, '2026-06-22T00:31:00Z') <= 2, 'sunset about 20:31 EDT');
  // 1 Nov 2026: clocks went back at 2 AM; published sunrise 6:26 AM and sunset 4:52 PM (EST).
  const nov = sunEvents(Date.parse('2026-11-01T05:00:00Z'), NYC);
  assert.ok(minutesApart(nov.sunrise, '2026-11-01T11:26:00Z') <= 3);
  assert.ok(minutesApart(nov.sunset, '2026-11-01T21:52:00Z') <= 3);
});

test('sun: dark and light either side of sunset and sunrise', () => {
  assert.equal(isDark(Date.parse('2026-12-04T21:20:00Z'), NYC), false, '16:20 EST: still light');
  assert.equal(isDark(Date.parse('2026-12-04T21:40:00Z'), NYC), true, '16:40 EST: dark');
  assert.equal(isDark(Date.parse('2026-12-04T11:50:00Z'), NYC), true, '06:50 EST: still dark');
  assert.equal(isDark(Date.parse('2026-12-04T12:20:00Z'), NYC), false, '07:20 EST: light');
  assert.ok(sunElevation(Date.parse('2026-12-04T17:00:00Z'), NYC) > 20, 'noon-ish winter sun is above 20 degrees');
});

test('sun: polar day and polar night have no sunrise or sunset', () => {
  const north = { lat: 80, lon: 0 };
  assert.deepEqual(sunEvents(Date.parse('2026-06-21T00:00:00Z'), north), { sunrise: null, sunset: null });
  assert.equal(isDark(Date.parse('2026-06-21T00:00:00Z'), north), false);
  assert.equal(isDark(Date.parse('2026-12-21T12:00:00Z'), north), true);
});

test('sun: the reference point comes from the zone table, a settings override wins, an unknown zone gives nothing', () => {
  assert.deepEqual(parseIso6709('+404251-0740023')?.lat.toFixed(4), '40.7142');
  assert.equal(parseIso6709('+404251-0740023')?.lon.toFixed(4), '-74.0064');
  assert.deepEqual(parseIso6709('+4042-07400'), { lat: 40 + 42 / 60, lon: -74 });
  assert.equal(parseIso6709('nonsense'), null);
  assert.equal(parseIso6709('+994251-0740023'), null, 'a latitude beyond 90 is refused');
  const tab = '# comment\nUS\t+404251-0740023\tAmerica/New_York\tEastern\nUS\t+415100-0873900\tAmerica/Chicago\tCentral\n';
  assert.ok(placeFromZoneTab(tab, 'America/Chicago'));
  assert.equal(placeFromZoneTab(tab, 'Mars/Olympus'), null);
  const read = (file: string) => (file.endsWith('zone.tab') ? tab : null);
  assert.ok(placeFor('America/New_York', read));
  assert.deepEqual(placeFor('America/New_York', read, { lat: 1, lon: 2 }), { lat: 1, lon: 2 });
  assert.equal(placeFor('UTC', read), null);
  assert.equal(placeFor(null, read), null);
  assert.equal(placeFor('America/New_York', () => null), null, 'no zone table: nothing');
});
