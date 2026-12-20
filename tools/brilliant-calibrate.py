#!/usr/bin/env python3
"""Motion-sensor calibration report, from the plugin's sensor level log.

Turn on "Log the motion sensors' levels" in the plugin's settings (Advanced). The plugin then writes
sensor-levels.csv in its folder in Homebridge's storage: each motion sensor's level, with its two
thresholds, around every motion message and every 5 minutes. A sensor reports motion when its level
rises above its "threshold for motion" (the upper one) and no
motion when it falls below its "threshold for no motion" (the lower one); in between it keeps its
state. The log and this report print them as "no motion / motion". This reads that file:

    brilliant-calibrate.py report [--file FILE] [--last HOURS] [--switch NAME] [--events N]

and prints, per switch:
  - its thresholds (and when they changed);
  - its resting level (the readings every 5 minutes with nothing happening), and how far below the
    threshold for motion the highest one came;
  - its motion events: how many, how long each lasted, and the highest level read during each,
    against the threshold for motion. Events whose level was never read above it are the interesting
    ones: motion reported without a reading getting there (a level that rose and fell between two
    readings a second apart, or something else).

The "level" is the switch's property 0x0b, taken to be its motion level. Nothing is sent anywhere or
changed, and this only reads the file. Python 3.9 or later, standard library only.
"""
import argparse
import csv
import os
import statistics
import sys
from datetime import datetime, timedelta

DEFAULT_FILE = os.environ.get('BRILLIANT_SENSOR_LOG', '/var/lib/homebridge/brilliant-local/sensor-levels.csv')
AFTER_CLEAR = 6.0  # seconds after "motion cleared" that still belong to the event
STALE_EVENT = 90.0  # seconds without a row for an event that never cleared, after which a motion is a new one


def read_rows(path):
    """All rows of the file and its older copy (.1), oldest first."""
    rows = []
    for p in (path + '.1', path):
        if not os.path.exists(p):
            continue
        try:
            f = open(p, newline='', errors='replace')
        except OSError as e:
            sys.exit('Cannot read %s (%s): run it as the user Homebridge runs as, or with sudo.' % (p, e.strerror))
        with f:
            # A file that was being written when the power went (or the card was full) can hold runs of NUL
            # bytes, which Python 3.9's csv module refuses: drop them, a damaged line is skipped below.
            for r in csv.DictReader(f.read().replace('\x00', '').splitlines()):
                if r.get('switch') is None or r.get('event') is None:
                    continue  # a line cut short after its time: not a whole row
                try:
                    # Python 3.9's fromisoformat doesn't take a trailing Z
                    r['_t'] = datetime.fromisoformat(r['time'][:-1] + '+00:00' if r['time'].endswith('Z') else r['time'])
                except (KeyError, TypeError, ValueError, AttributeError):
                    continue
                if r['_t'].tzinfo is None:
                    continue  # a line cut short (a date and no time zone): not a whole row
                rows.append(r)
    rows.sort(key=lambda r: r['_t'])
    return rows


def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def fmt(v):
    return '-' if v is None else ('%g' % v)


# Levels that belong to a motion event: read by the plugin after a motion message ("motion"), heard as a
# panel's answer ("heard"), or pushed by a panel's own motion sensor while its level reporting is on ("pushed").
EVENT_LEVELS = ('motion', 'heard', 'pushed')


def events_of(rows):
    """[(start, end or None, [levels read during it], signal list)] from one switch's rows in time order."""
    events, cur = [], None
    for r in rows:
        t, e = r['_t'], r['event']
        before = cur['last'] if cur is not None else None  # the event's last row before this one
        # A level a panel pushed doesn't keep an event going: it keeps coming at rest, so an event whose end was never
        # heard (the panel went away during it) would never go stale.
        if cur is not None and e in ('cleared', 'motion', 'level') and (e != 'level' or r['why'] in ('motion', 'heard')):
            cur['last'] = t
        if e == 'motion':
            # a new event unless it continues one: moved again soon after it cleared, or while it was
            # still going (a lost "cleared" message mustn't join events hours apart)
            quiet = (t - before).total_seconds() if cur is not None else None
            continues = cur is not None and (cur['end'] is None and quiet <= STALE_EVENT or cur['end'] is not None and (t - cur['end']).total_seconds() <= AFTER_CLEAR)
            if not continues:
                cur = {'start': t, 'end': None, 'last': t, 'levels': [], 'signals': []}
                events.append(cur)
            else:
                cur['end'] = None  # moved again before the end window
            s = num(r['signal'])
            if s is not None:
                cur['signals'].append(s)
        elif e == 'cleared' and cur is not None and cur['end'] is None:
            cur['end'] = t
        elif e == 'level' and cur is not None and r['why'] in EVENT_LEVELS:
            open_now = cur['end'] is None and (r['why'] != 'pushed' or (t - cur['last']).total_seconds() <= STALE_EVENT)
            if open_now or cur['end'] is not None and (t - cur['end']).total_seconds() <= AFTER_CLEAR:
                v = num(r['level'])
                if v is not None:
                    cur['levels'].append((t, v, num(r['low']), num(r['high'])))
                    r['_in_event'] = True
    return events


def report(path, last, switch, show):
    rows = read_rows(path)
    if not rows:
        sys.exit('No rows in %s (or its .1 copy). Is "Log the motion sensors\' levels" on in the plugin\'s settings, and has the child bridge restarted since?' % path)
    if last <= 0:
        sys.exit('--last must be more than 0 hours.')
    since = rows[-1]['_t'] - timedelta(hours=last)
    rows = [r for r in rows if r['_t'] >= since]
    names = sorted({r['switch'] for r in rows})
    if switch:
        names = [n for n in names if switch.lower() in n.lower()]
        if not names:
            sys.exit('No switch with "%s" in its name in the log.' % switch)
    print('%s to %s: %d row(s), %d switch(es).' % (rows[0]['_t'].strftime('%Y-%m-%d %H:%M'), rows[-1]['_t'].strftime('%Y-%m-%d %H:%M'), len(rows), len(names)))
    for name in names:
        mine = [r for r in rows if r['switch'] == name]
        print('\n%s' % name)
        limits = []
        for r in mine:
            if r['event'] == 'limits':
                limits.append((r['_t'], num(r['low']), num(r['high'])))
        for t, low, high in limits:
            print('  thresholds %s / %s (no motion / motion) from %s' % (fmt(low), fmt(high), t.strftime('%m-%d %H:%M')))
        if not limits:
            known = {(num(r['low']), num(r['high'])) for r in mine if r['low'] or r['high']}
            for low, high in sorted(known, key=str):
                print('  thresholds %s / %s (no motion / motion)' % (fmt(low), fmt(high)))
        low = next((num(r['low']) for r in reversed(mine) if r['low']), None)
        high = next((num(r['high']) for r in reversed(mine) if r['high']), None)
        events = events_of(mine)
        # At rest: a switch's regular readings, and the levels a panel pushed outside its motion events (each change it
        # reported while nobody set it off, so a level that came close to "motion above" shows here).
        rest_rows = [r for r in mine if r['event'] == 'level' and (r['why'] == 'rest' or r['why'] == 'pushed' and not r.get('_in_event'))
                     and num(r['level']) is not None]
        rest = [num(r['level']) for r in rest_rows]
        if rest:
            # each reading against the threshold for motion in force when it was taken
            gaps = [num(r['high']) - num(r['level']) for r in rest_rows if num(r['high']) is not None]
            closest = ''
            if gaps:
                gap = min(gaps)
                closest = '; the highest came %s below the threshold for motion' % fmt(gap) if gap >= 0 else '; the highest was %s above the threshold for motion' % fmt(-gap)
            print('  resting level (%d readings): lowest %s, typical %s, highest %s%s' % (
                len(rest), fmt(min(rest)), fmt(statistics.median(rest)), fmt(max(rest)), closest))
        else:
            print('  resting level: no readings yet')
        print('  motion events: %d' % len(events))
        if not events:
            continue
        peaks, quiet, above = [], [], 0
        for ev in events:
            levels = [v for _t, v, _l, _h in ev['levels']]
            peak = max(levels) if levels else None
            ev['peak'] = peak
            # each event against the thresholds in force then (every row carries them)
            ev_high = next((h for _t, _v, _l, h in reversed(ev['levels']) if h is not None), high)
            if peak is not None:
                peaks.append(peak)
                if ev_high is not None and peak >= ev_high:
                    above += 1
                if ev_high is not None and peak < ev_high:
                    quiet.append(ev)
        if peaks:
            print('  highest level read in each event: lowest %s, typical %s, highest %s (%d of %d events were read)' % (
                fmt(min(peaks)), fmt(statistics.median(peaks)), fmt(max(peaks)), len(peaks), len(events)))
            print('  read above the threshold for motion in %d, never in %d' % (above, len(quiet)))
        else:
            print('  no levels were read during these events (the radio was busy, or the switch did not answer)')
        show = max(show, 0)
        print('  last %d event(s):' % min(show, len(events)))
        for ev in (events[-show:] if show else []):
            length = (ev['end'] - ev['start']).total_seconds() if ev['end'] else None
            readings = ', '.join('%g' % v for _t, v, _l, _h in ev['levels'][:12])
            print('    %s  %s  peak %s  levels [%s]%s' % (
                ev['start'].strftime('%m-%d %H:%M:%S'),
                'lasted %.0f s' % length if length is not None else 'no end heard',
                fmt(ev.get('peak')), readings, '  <- never read above the threshold for motion' if ev in quiet else ''))


def main(argv=None):
    ap = argparse.ArgumentParser(description='Motion-sensor calibration report')
    sub = ap.add_subparsers(dest='cmd', required=True)
    r = sub.add_parser('report', help="report on the plugin's sensor level log")
    r.add_argument('--file', default=DEFAULT_FILE, help='the log file (default: %(default)s)')
    r.add_argument('--last', type=float, default=24, help='hours to report on, back from the newest row (default 24)')
    r.add_argument('--switch', help='only switches with this in their name')
    r.add_argument('--events', type=int, default=8, help='how many recent events to list per switch (default 8)')
    args = ap.parse_args(argv)
    report(args.file, args.last, args.switch, args.events)


if __name__ == '__main__':
    main()
