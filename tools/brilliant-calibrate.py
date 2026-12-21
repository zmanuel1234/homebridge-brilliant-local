#!/usr/bin/env python3
"""Motion-sensor calibration report, from the plugin's sensor level log.

Turn on "Log the motion sensors' levels" in the plugin's settings (Advanced). The plugin then writes
sensor-levels.csv in its folder in Homebridge's storage: each motion sensor's level, with its two
thresholds, around every motion message and every 5 minutes. A sensor reports motion when its level
rises above its "threshold for motion" (the upper one) and no
motion when it falls below its "threshold for no motion" (the lower one); in between it keeps its
state. The log and this report print them as "no motion / motion". This reads that file:

    brilliant-calibrate.py report [--file FILE] [--last HOURS] [--switch NAME] [--events N]
                                  [--group "NAME,NAME,..." ...] [--within SECONDS] [--input-within SECONDS]
    brilliant-calibrate.py timeline --from HH:MM [--to HH:MM] [--date YYYY-MM-DD] [--switch NAME ...]
                                    [--levels] [--repeats] [--rest] [--file FILE]

and prints, per switch:
  - its thresholds (a line each time they changed);
  - its resting level (the readings every 5 minutes with nothing happening), and how far below the
    threshold for motion the highest one came;
  - its motion events: how many, how long each lasted, and the highest level read during each,
    against the threshold for motion. Events whose level was never read above it are the interesting
    ones: motion reported without a reading getting there (a level that rose and fell between two
    readings a second apart, or something else).
A panel's own sensor sends its level only when it changes: its resting level is weighed by time, with its near
misses (rises above the threshold for no motion without motion) and its level when motion started and cleared.
With --group (sensors in one place), per group: the events no other sensor there saw (alone: likely false) and,
with three or more, the ones a sensor missed that two or more others saw.
A motion input (another sensor passed on to the plugin, a Ring one say) has its motion in the log with no level. It can
be in a group like any sensor; it arrives later than the switches' motion (Ring's goes through its servers), so it is
matched with a wider slack (--input-within), and the group says how long after the first switch it typically came.

timeline lists what every sensor did between two times, one line per motion, end and level read, in the log's own
(local) time: for walk tests, to line up each step with what each sensor saw. --from and --to are times of day on the
newest day in the log (or --date); --to defaults to 15 minutes after --from. It lists each motion and each end; --levels
adds the levels read during motion (how strongly each sensor saw it), --rest the readings every 5 minutes at rest, and
--repeats the repeats a switch sends of its motion and its end every few seconds.

The "level" is the switch's property 0x0b, taken to be its motion level. Nothing is sent anywhere or
changed, and this only reads the file. Python 3.9 or later, standard library only.
"""
import argparse
import bisect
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
NEAR_MISSES_SHOWN = 5
LONE_SHOWN = 5
LOG_GAP = 15 * 60.0  # seconds with no row at all in the log: the plugin wasn't logging (a restart, or it was off)


def events_of(rows):
    """[{start, end or None, last, levels [(t, level, low, high)], signals, at_motion, at_clear}] from one sensor's rows
    in time order. A panel's motion and cleared rows carry its level at that moment (at_motion, at_clear)."""
    events, cur = [], None
    for r in rows:
        t, e = r['_t'], r['event']
        before = cur['last'] if cur is not None else None  # the event's last row before this one
        # A level a panel pushed doesn't keep an event going: it keeps coming at rest, so an event whose end was never
        # heard (the panel went away during it) would never go stale.
        # (a motion that starts a new event is not the old one's last row: it would stretch an event whose end was lost)
        if cur is not None and e in ('cleared', 'level') and (e != 'level' or r['why'] in ('motion', 'heard')):
            cur['last'] = t
        if e == 'motion':
            # a new event unless it continues one: moved again soon after it cleared, or while it was
            # still going (a lost "cleared" message mustn't join events hours apart)
            quiet = (t - before).total_seconds() if cur is not None else None
            continues = cur is not None and (cur['end'] is None and quiet <= STALE_EVENT or cur['end'] is not None and (t - cur['end']).total_seconds() <= AFTER_CLEAR)
            if not continues:
                cur = {'start': t, 'end': None, 'last': t, 'levels': [], 'signals': [], 'at_motion': num(r['level']), 'at_clear': None}
                events.append(cur)
            else:
                cur['last'] = t
                cur['end'] = None  # moved again before the end window
            s = num(r['signal'])
            if s is not None:
                cur['signals'].append(s)
        elif e == 'cleared' and cur is not None and cur['end'] is None:
            cur['end'] = t
            cur['at_clear'] = num(r['level'])
        elif e == 'level' and cur is not None and r['why'] in EVENT_LEVELS:
            open_now = cur['end'] is None and (r['why'] != 'pushed' or (t - cur['last']).total_seconds() <= STALE_EVENT)
            if open_now or cur['end'] is not None and (t - cur['end']).total_seconds() <= AFTER_CLEAR:
                v = num(r['level'])
                if v is not None:
                    cur['levels'].append((t, v, num(r['low']), num(r['high'])))
                    r['_in_event'] = cur
    return events


def event_span(ev):
    """(start, end) of an event, an end never heard taken as its last row."""
    return ev['start'], ev['end'] if ev['end'] is not None else ev['last']


def threshold_changes(mine):
    """[(time or None, low, high)]: the thresholds in force, a line each time they change. From the 'limits' rows
    (a switch's, read by the plugin), or else from what every row carries (a panel's)."""
    limits = [r for r in mine if r['event'] == 'limits']
    src = limits if limits else [r for r in mine if r['low'] or r['high']]
    out, last = [], None
    for r in src:
        pair = (num(r['low']), num(r['high']))
        if pair == (None, None) or pair == last:
            continue
        out.append((r['_t'] if limits or out else None, pair[0], pair[1]))
        last = pair
    return out


def is_input(mine):
    return any(r.get('address') == 'input' for r in mine)


def is_panel(mine):
    return any(r.get('address') == 'panel' for r in mine)


def subtract(pieces, busy):
    """`pieces` [(start, end, level)] with the times in `busy` [(start, end)] taken out; both in any order."""
    merged = []
    for bs, be in sorted(busy):
        if merged and bs <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], be)
        else:
            merged.append([bs, be])
    begins = [b[0] for b in merged]
    out = []
    for s, e, v in pieces:
        i = max(bisect.bisect_right(begins, s) - 1, 0)
        cur = s
        while i < len(merged) and merged[i][0] < e:
            bs, be = merged[i]
            if be > cur:
                if bs > cur:
                    out.append((cur, bs, v))
                cur = max(cur, be)
            i += 1
        if cur < e:
            out.append((cur, e, v))
    return out


def pushed_at_rest(mine, events, until, gaps=()):
    """A panel's level over time outside its motion events: [(start, end, level)], each pushed level holding until the
    next one (or `until`), with the events (and the few seconds around each) and the gaps in the log taken out."""
    # A "stopped" row (reporting turned off, or the panel went away) ends the level before it: after it there is none.
    pushed = [r for r in mine if r['event'] == 'level' and (r['why'] == 'pushed' and num(r['level']) is not None or r['why'] == 'stopped')]
    # A panel pushes its level a moment before it reports motion: those seconds belong to the event, not to rest.
    pad = timedelta(seconds=AFTER_CLEAR)
    busy = [(s - pad, e + pad) for s, e in (event_span(ev) for ev in events)] + list(gaps)
    pieces = []
    for i, r in enumerate(pushed):
        if r['why'] == 'stopped':
            continue
        # A level from an event whose end was never heard (the panel went away during it) says nothing about later.
        ev = r.get('_in_event')
        if ev and ev['end'] is None:
            continue
        end = pushed[i + 1]['_t'] if i + 1 < len(pushed) else until
        if end > r['_t']:
            pieces.append((r['_t'], end, num(r['level'])))
    return subtract(pieces, busy)


def log_gaps(rows):
    """[(start, end)]: stretches with no row at all in the log, when the plugin wasn't logging."""
    out = []
    for a, b in zip(rows, rows[1:]):
        if (b['_t'] - a['_t']).total_seconds() > LOG_GAP:
            out.append((a['_t'], b['_t']))
    return out


def weighted_median(pieces):
    total = sum((e - s).total_seconds() for s, e, _v in pieces)
    acc = 0.0
    for s, e, v in sorted(pieces, key=lambda p: p[2]):
        acc += (e - s).total_seconds()
        if acc >= total / 2:
            return v
    return None


def rest_pushed(mine):
    """A panel's pushed level rows at rest, with motion rows between them (as None): not in an event, and not the level
    it pushed a moment before reporting motion (that is the motion's rise)."""
    starts = sorted(r['_t'] for r in mine if r['event'] == 'motion')
    lead = timedelta(seconds=AFTER_CLEAR)
    out = []
    for r in mine:
        if r['event'] == 'motion':
            out.append(None)
        elif r['event'] == 'level' and r['why'] == 'pushed' and not r.get('_in_event') and num(r['level']) is not None:
            i = bisect.bisect_left(starts, r['_t'])
            if i < len(starts) and starts[i] - r['_t'] <= lead:
                continue  # pushed a moment before a motion: that motion's rise
            out.append(r)
    return out


def near_misses(rest, low):
    """Rises of a panel's pushed level at rest above its threshold for no motion, without a motion: [(time of the
    peak, peak)]. Consecutive levels above it are one rise. One that went past the threshold for motion too is the
    strongest sign of a motion the panel didn't report."""
    out, cur = [], None
    for r in rest:
        if r is None:
            cur = None
            continue
        v = num(r['level'])
        if v is None:
            continue
        if low is not None and v > low:
            if cur is None:
                cur = [r['_t'], v]
                out.append(cur)
            elif v > cur[1]:
                cur[0], cur[1] = r['_t'], v
        else:
            cur = None
    return out


def hours(seconds):
    if seconds >= 3600:
        return '%.1f h' % (seconds / 3600)
    return '%.0f min' % (seconds / 60) if seconds >= 60 else '%.0f s' % seconds


def panel_lines(mine, events, until, low, high, gaps=()):
    """The extra lines for a panel's own sensor, whose level comes only when it changes."""
    lines = []
    rest = rest_pushed(mine)
    pieces = pushed_at_rest(mine, events, until, gaps)
    total = sum((e - s).total_seconds() for s, e, _v in pieces)
    if pieces and total > 0:
        def at(cond):
            share = 100.0 * sum((e - s).total_seconds() for s, e, v in pieces if cond(v)) / total
            return '<1%' if 0 < share < 0.5 else '%.0f%%' % share
        # the highest of every level pushed at rest, also one that lasted no time at all
        top = max([v for _s, _e, v in pieces] + [num(r['level']) for r in rest if r is not None])
        extra = '' if low is None else ', above its threshold for no motion (%s) for %s' % (fmt(low), at(lambda v: v > low))
        lines.append('  at rest (over %s, each level weighed by how long it held): at 0 for %s, typical %s%s, highest %s%s' % (
            hours(total), at(lambda v: v == 0), fmt(weighted_median(pieces)), extra, fmt(top),
            '' if high is None else (' (%s below the threshold for motion)' % fmt(high - top) if top < high else ' (at or above the threshold for motion)')))
    else:
        lines.append('  at rest: no levels pushed yet (is its Motion level reporting on?)')
    misses = near_misses(rest, low)
    if low is not None:
        if misses:
            above = [m for m in misses if high is not None and m[1] >= high]
            shown = ', '.join('%s %s%s' % (t.strftime('%m-%d %H:%M:%S'), fmt(v), '!' if high is not None and v >= high else '')
                              for t, v in sorted(misses, key=lambda m: -m[1])[:NEAR_MISSES_SHOWN])
            lines.append('  near misses (rose above %s at rest, no motion): %d, highest first: %s' % (fmt(low), len(misses), shown))
            if above:
                lines.append('    ! %d went past the threshold for motion (%s) without the panel reporting motion' % (len(above), fmt(high)))
        else:
            lines.append('  near misses (rose above %s at rest, no motion): none' % fmt(low))
    at_m = [ev['at_motion'] for ev in events if ev['at_motion'] is not None]
    at_c = [ev['at_clear'] for ev in events if ev['at_clear'] is not None]
    if at_m or at_c:
        part = lambda xs: 'lowest %s, typical %s, highest %s' % (fmt(min(xs)), fmt(statistics.median(xs)), fmt(max(xs))) if xs else 'none'
        lines.append('  level when it reported motion: %s; when it cleared: %s' % (part(at_m), part(at_c)))
    return lines


def report_sensor(name, mine, until, show, gaps=()):
    print('\n%s' % name)
    changes = threshold_changes(mine)
    for t, lo, hi in changes:
        print('  thresholds %s / %s (no motion / motion)%s' % (fmt(lo), fmt(hi), ' from %s' % t.strftime('%m-%d %H:%M') if t else ''))
    low = changes[-1][1] if changes else None
    high = changes[-1][2] if changes else None
    events = events_of(mine)
    if is_input(mine):
        return report_input(mine, events, show)
    panel = is_panel(mine)
    rest_rows = [r for r in mine if r['event'] == 'level' and (r['why'] == 'rest' or r['why'] == 'pushed' and not r.get('_in_event'))
                 and num(r['level']) is not None]
    rest = [num(r['level']) for r in rest_rows]
    if panel:
        for line in panel_lines(mine, events, until, low, high, gaps):
            print(line)
    elif rest:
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
        return events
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
    elif panel:
        print('  no levels came during these events (its Motion level reporting was off then)')
    else:
        print('  no levels were read during these events (the radio was busy, or the switch did not answer)')
    show = max(show, 0)
    print('  last %d event(s):' % min(show, len(events)))
    for ev in (events[-show:] if show else []):
        length = (ev['end'] - ev['start']).total_seconds() if ev['end'] else None
        readings = ', '.join('%g' % v for _t, v, _l, _h in ev['levels'][:12])
        at = ''
        if panel and (ev['at_motion'] is not None or ev['at_clear'] is not None):
            at = '  at motion %s, at cleared %s' % (fmt(ev['at_motion']), fmt(ev['at_clear']))
        print('    %s  %s  peak %s  levels [%s]%s%s' % (
            ev['start'].strftime('%m-%d %H:%M:%S'),
            'lasted %.0f s' % length if length is not None else 'no end heard',
            fmt(ev.get('peak')), readings, at, '  <- never read above the threshold for motion' if ev in quiet else ''))
    return events


def report_input(mine, events, show):
    """A motion input: its motion only (no level, no thresholds), and its end if its sender passed that on."""
    print('  a motion input (passed on to the plugin by Home or over its socket): no level, only its motion')
    whys = sorted({r['why'] for r in mine if r['event'] == 'motion' and r['why']})
    print('  motion events: %d%s' % (len(events), ' (came by %s)' % ' and '.join(whys) if whys else ''))
    if not events:
        return events
    ended = [ev for ev in events if ev['end'] is not None]
    if ended:
        lengths = [(ev['end'] - ev['start']).total_seconds() for ev in ended]
        print('  lasted (from motion to its end, %d of %d events): shortest %.0f s, typical %.0f s, longest %.0f s' % (
            len(ended), len(events), min(lengths), statistics.median(lengths), max(lengths)))
    else:
        print('  its end is not passed on, so an event is its motion messages (ones %g s apart or less are one)' % STALE_EVENT)
    show = max(show, 0)
    if show:
        print('  last %d event(s):' % min(show, len(events)))
    for ev in (events[-show:] if show else []):
        if ev['end'] is not None:
            length = 'lasted %.0f s' % (ev['end'] - ev['start']).total_seconds()
        else:
            s, e = event_span(ev)
            length = 'motion for %.0f s' % (e - s).total_seconds() if e > s else 'one motion message'
        print('    %s  %s' % (ev['start'].strftime('%m-%d %H:%M:%S'), length))
    for ev in events:
        ev['peak'] = None
    return events


def find_sensor(names, wanted):
    """The one sensor name `wanted` stands for: an exact name (case ignored), or else the only one containing it."""
    exact = [n for n in names if n.lower() == wanted.lower()]
    if exact:
        return exact[0], None
    loose = [n for n in names if wanted.lower() in n.lower()]
    if len(loose) == 1:
        return loose[0], None
    if not loose:
        return None, 'no sensor in the log has "%s" in its name' % wanted
    return None, '"%s" matches more than one sensor: %s' % (wanted, ', '.join(sorted(loose)))


def group_report(members, events, within, show, first_seen=None, input_within=None, inputs=()):
    """Sensors in one place: which events the others saw too. `events`: sensor -> its events. Two events (of any two
    sensors) go together when they overlap in time, with `within` seconds of slack at each end (`input_within` for a
    motion input's events: they arrive late); a moment is a set of events joined that way, so a sensor still in motion
    from earlier has seen a later start."""
    print('\nGroup: %s' % ', '.join(members))
    if len(members) < 2:
        print('  a group needs at least two sensors')
        return
    # A motion input's wider slack is only in front of its events (it arrives after the switches), never after them.
    pad = timedelta(seconds=within)
    lead = {m: timedelta(seconds=input_within if m in inputs and input_within is not None else within) for m in members}
    every = sorted(((event_span(ev), m, ev) for m in members for ev in events.get(m, [])), key=lambda x: x[0][0])
    # Moments: events chained by overlap (sorted by start, each joins the moment if it starts before its end + slack).
    moments = []
    for (s, e), m, ev in every:
        if moments and s - lead[m] <= moments[-1]['end']:
            mo = moments[-1]
            mo['end'] = max(mo['end'], e + pad)
        else:
            mo = {'end': e + pad, 'items': []}
            moments.append(mo)
        mo['items'].append((m, ev))
    lone = {m: [] for m in members}
    missed = {m: 0 for m in members}
    skipped = {m: 0 for m in members}  # moments it would have missed, from before it was in the log
    sizes = {}
    for mo in moments:
        seen = {m for m, _ev in mo['items']}
        sizes[len(seen)] = sizes.get(len(seen), 0) + 1
        if len(seen) == 1:
            lone[next(iter(seen))].extend(ev for _m, ev in mo['items'])
        elif len(members) >= 3:
            when = min(ev['start'] for _m, ev in mo['items'])
            for m in members:
                # Only once it was in the log at all: a sensor logged from this afternoon didn't miss this morning.
                if m not in seen:
                    if first_seen is None or first_seen.get(m) is None or first_seen[m] <= when:
                        missed[m] += 1
                    else:
                        skipped[m] += 1
    slack = 'within %g s' % within
    if any(m in inputs for m in members) and input_within is not None and input_within != within:
        slack += ', %g s for a motion input' % input_within
    print('  moments with motion: %d (events overlapping in time, or %s, are one moment)' % (len(moments), slack))
    print('  sensors that saw each: %s' % ', '.join('%d in %d' % (n, sizes[n]) for n in sorted(sizes, reverse=True)))
    for m in members:
        n = len(events.get(m, []))
        line = '  %s: %d event(s), %d alone' % (m, n, len(lone[m]))
        if skipped[m]:
            line += ' (in the log only from %s: %d earlier moment(s) not counted as missed)' % (first_seen[m].strftime('%m-%d %H:%M'), skipped[m])
        if len(members) >= 3:
            line += ', missed %d the others saw' % missed[m]
        print(line)
        listed = lone[m][-min(max(show, 0), LONE_SHOWN):] if show > 0 else []
        for ev in listed:
            s, e = event_span(ev)
            print('    alone at %s  %s  peak %s' % (ev['start'].strftime('%m-%d %H:%M:%S'),
                                                    'lasted %.0f s' % (e - s).total_seconds() if ev['end'] else 'no end heard', fmt(ev.get('peak'))))
    for m in members:
        if m not in inputs:
            continue
        # How long after the nearest start of another sensor each of its events came: the delay of its path to the
        # plugin. Only starts within the slack count: one joined only by overlap (someone lingering) says nothing of it.
        limit = input_within if input_within is not None else within
        delays = []
        for mo in moments:
            others = [ev['start'] for n, ev in mo['items'] if n != m and n not in inputs]
            for n, ev in mo['items']:
                if n == m and others:
                    d = min(((ev['start'] - o).total_seconds() for o in others), key=abs)
                    if abs(d) <= limit:
                        delays.append(d)
        if delays:
            print('  %s came %.0f s after the nearest start of another sensor, typically (from %.0f to %.0f s, %d event(s))%s' % (
                m, statistics.median(delays), min(delays), max(delays), len(delays),
                '; a negative one: it was first' if min(delays) < 0 else ''))
            if max(abs(d) for d in delays) > limit * 0.8:
                print('    some came close to --input-within (%g s): try a larger one to be sure none are split off' % limit)
    print('  "alone": no other sensor here was in motion then, likely a false trigger.')
    if len(members) == 2:
        print('  With two sensors, an event on one alone is either a false trigger on it or one the other missed.')
    else:
        print('  "missed": two or more others were in motion and it was not, perhaps too high a threshold for motion.')


def report(path, last, switch, show, groups=(), within=10.0, input_within=15.0):
    rows = read_rows(path)
    if not rows:
        sys.exit('No rows in %s (or its .1 copy). Is "Log the motion sensors\' levels" on in the plugin\'s settings, and has the child bridge restarted since?' % path)
    if last <= 0:
        sys.exit('--last must be more than 0 hours.')
    if within <= 0:
        sys.exit('--within must be more than 0 seconds.')
    if input_within <= 0:
        sys.exit('--input-within must be more than 0 seconds.')
    since = rows[-1]['_t'] - timedelta(hours=last)
    # When each sensor's motion has been in the log, by its 'connected' rows (a panel's; written from 0.5.0-beta.3 on),
    # including the last one before the window: a panel connected yesterday is in the log from the window's start.
    connected = {}
    for r in rows:
        if r['why'] == 'connected':
            name = r['switch']
            if r['_t'] <= since or name not in connected:
                connected[name] = max(r['_t'], since)
    rows = [r for r in rows if r['_t'] >= since]
    until = rows[-1]['_t']
    every = sorted({r['switch'] for r in rows})
    # Groups are checked before anything is printed, so a misspelt name stops at once.
    resolved = []
    for g in groups:
        members = []
        for part in [p.strip() for p in g.split(',') if p.strip()]:
            n, why = find_sensor(every, part)
            if n is None:
                sys.exit('--group: %s.' % why)
            if n not in members:
                members.append(n)
        resolved.append(members)
    names = every
    if switch:
        names = [n for n in names if switch.lower() in n.lower()]
        if not names:
            sys.exit('No switch with "%s" in its name in the log.' % switch)
    print('%s to %s: %d row(s), %d switch(es).' % (rows[0]['_t'].strftime('%Y-%m-%d %H:%M'), until.strftime('%Y-%m-%d %H:%M'), len(rows), len(names)))
    by_name = {}
    for r in rows:
        by_name.setdefault(r['switch'], []).append(r)
    gaps = log_gaps(rows)
    events = {}
    for name in names:
        events[name] = report_sensor(name, by_name[name], until, show, gaps)
    for members in resolved:
        for m in members:
            if m not in events:
                events[m] = events_of(by_name[m])
                for ev in events[m]:
                    levels = [v for _t, v, _l, _h in ev['levels']]
                    ev['peak'] = max(levels) if levels else None
        # From its 'connected' row if it has one; for a log from before those rows, its first row (a switch logs every few
        # minutes, so that is close; a panel's first row is only a guess, and the report says when it used it).
        first_seen = {m: connected.get(m, by_name[m][0]['_t'] if by_name.get(m) else None) for m in members}
        inputs = {m for m in members if is_input(by_name.get(m, []))}
        group_report(members, events, within, show, first_seen, input_within, inputs)


def wall(r):
    """A row's time on the clock of the place it was written (its own UTC offset), without the offset."""
    return r['_t'].replace(tzinfo=None)


def parse_clock(text, day):
    """HH:MM or HH:MM:SS on `day` (a date), or a full YYYY-MM-DDTHH:MM[:SS]; None when it isn't one."""
    text = text.strip()
    for fmt in ('%Y-%m-%dT%H:%M:%S', '%Y-%m-%dT%H:%M', '%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M'):
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            pass
    for fmt in ('%H:%M:%S', '%H:%M'):
        try:
            t = datetime.strptime(text, fmt)
            return datetime(day.year, day.month, day.day, t.hour, t.minute, t.second)
        except ValueError:
            pass
    return None


def short_name(name):
    return name[:-len(' Motion')] if name.endswith(' Motion') else name


def timeline(path, start_text, end_text=None, date_text=None, switches=(), repeats=False, rest=False, levels=False):
    rows = read_rows(path)
    if not rows:
        sys.exit('No rows in %s (or its .1 copy). Is "Log the motion sensors\' levels" on in the plugin\'s settings?' % path)
    newest = wall(rows[-1])
    day = newest.date()
    if date_text:
        try:
            day = datetime.strptime(date_text.strip(), '%Y-%m-%d').date()
        except ValueError:
            sys.exit('--date must be YYYY-MM-DD.')
    start = parse_clock(start_text, day)
    if start is None:
        sys.exit('--from must be a time of day, HH:MM or HH:MM:SS (or YYYY-MM-DDTHH:MM).')
    # A time of day later than the newest row, with no date given: the day before (a walk at 23:50 looked at after midnight).
    rolled = False
    if not date_text and ':' in start_text and 'T' not in start_text and ' ' not in start_text.strip() and start > newest:
        start -= timedelta(days=1)
        rolled = True
    if end_text:
        end = parse_clock(end_text, start.date())
        if end is None:
            sys.exit('--to must be a time of day, HH:MM or HH:MM:SS (or YYYY-MM-DDTHH:MM).')
        if end == start:
            sys.exit('--to must be after --from.')
        if end < start and 'T' not in end_text and ' ' not in end_text.strip():
            end += timedelta(days=1)  # 23:55 to 00:05
        if end <= start:
            sys.exit('--to must be after --from.')
    else:
        end = start + timedelta(minutes=15)
    names = sorted({r['switch'] for r in rows})
    wanted = None
    if switches:
        wanted = set()
        for part in switches:
            # every sensor with this in its name (a part that fits several picks them all)
            found = [n for n in names if part.strip().lower() in n.lower()]
            if not found:
                sys.exit('--switch: no sensor in the log has "%s" in its name.' % part.strip())
            wanted.update(found)
    # Whether each sensor is in motion, from everything before the window too, so a repeat at its start is known as one.
    # It starts again after a gap in the log, a restart ('connected') or a stopped panel: a motion then is a new one.
    moving, ended, seen = {}, {}, {}
    lines = 0
    print('%s to %s%s%s' % (start.strftime('%Y-%m-%d %H:%M:%S'), end.strftime('%H:%M:%S'), '' if end.date() == start.date() else ' (next day)',
                            ' (the day before the newest row: that time of day has not come yet in the log)' if rolled else ''))
    for r in rows:
        # Wall time can go backwards at a clock change, so rows past the end don't stop the listing (they are skipped).
        t, n, e, why = wall(r), r['switch'], r['event'], r['why']
        if n in seen and (r['_t'] - seen[n]).total_seconds() > LOG_GAP or (e == 'level' and why in ('connected', 'stopped')):
            moving[n], ended[n] = False, False
        seen[n] = r['_t']
        if t >= end:
            continue
        repeat = False
        if e == 'motion':
            repeat = moving.get(n, False)
            moving[n], ended[n] = True, False
        elif e == 'cleared':
            repeat = ended.get(n, False)
            moving[n], ended[n] = False, True
        if t < start or (wanted is not None and n not in wanted):
            continue
        if repeat and not repeats:
            continue
        what = None
        if e == 'motion':
            what = 'motion' + (' (repeat)' if repeat else '')
            if r['address'] == 'panel' and num(r['level']) is not None:
                what += ', level %s' % fmt(num(r['level']))
            elif r['address'] == 'input' and why:
                what += ' (%s)' % why
        elif e == 'cleared':
            what = 'cleared' + (' (repeat)' if repeat else '')
            if r['address'] == 'panel' and num(r['level']) is not None:
                what += ', level %s' % fmt(num(r['level']))
        elif e == 'level':
            v = num(r['level'])
            if why in ('connected', 'stopped'):
                what = 'level log: ' + ('connected' if why == 'connected' else 'its level stopped')
            elif v is not None and (rest if why == 'rest' else levels):
                what = '  level %s%s' % (fmt(v), ' (at rest)' if why == 'rest' else '')
        elif e == 'limits':
            what = 'thresholds %s / %s' % (fmt(num(r['low'])), fmt(num(r['high'])))
        elif e in ('on', 'off'):
            what = 'its light %s' % e
        if what is None:
            continue
        lines += 1
        print('%s  %-42s %s' % (t.strftime('%H:%M:%S.') + t.strftime('%f')[:1], short_name(n)[:42], what))
    if not lines:
        print('(nothing in the log in that time%s)' % (' for those sensors' if wanted is not None else ''))


def main(argv=None):
    ap = argparse.ArgumentParser(description='Motion-sensor calibration report')
    sub = ap.add_subparsers(dest='cmd', required=True)
    r = sub.add_parser('report', help="report on the plugin's sensor level log")
    r.add_argument('--file', default=DEFAULT_FILE, help='the log file (default: %(default)s)')
    r.add_argument('--last', type=float, default=24, help='hours to report on, back from the newest row (default 24)')
    r.add_argument('--switch', help='only switches with this in their name')
    r.add_argument('--events', type=int, default=8, help='how many recent events to list per switch (default 8)')
    r.add_argument('--group', action='append', default=[], metavar='"NAME,NAME,..."',
                   help='sensors in one place, by name (or a unique part of it), comma-separated; can be given more than once')
    r.add_argument('--within', type=float, default=10.0, help='seconds within which sensors of a group count as seeing the same motion (default 10)')
    r.add_argument('--input-within', type=float, default=15.0,
                   help="seconds of slack for a motion input's events, which arrive late (default 15)")
    t = sub.add_parser('timeline', help='what every sensor did between two times, line by line (for walk tests)')
    t.add_argument('--file', default=DEFAULT_FILE, help='the log file (default: %(default)s)')
    t.add_argument('--from', dest='start', required=True, help='start, HH:MM or HH:MM:SS (local time, as in the log)')
    t.add_argument('--to', dest='end', help='end, HH:MM or HH:MM:SS (default: 15 minutes after --from)')
    t.add_argument('--date', help='the day, YYYY-MM-DD (default: the newest day in the log)')
    t.add_argument('--switch', action='append', default=[], help='only sensors with this in their name; can be given more than once')
    t.add_argument('--levels', action='store_true', help='also the levels read while in motion (how strongly each saw it)')
    t.add_argument('--repeats', action='store_true', help='also the repeats a switch sends of its motion and its end')
    t.add_argument('--rest', action='store_true', help='also the readings every 5 minutes at rest')
    args = ap.parse_args(argv)
    if args.cmd == 'timeline':
        timeline(args.file, args.start, args.end, args.date, args.switch, args.repeats, args.rest, args.levels)
        return
    report(args.file, args.last, args.switch, args.events, args.group, args.within, args.input_within)


if __name__ == '__main__':
    main()
