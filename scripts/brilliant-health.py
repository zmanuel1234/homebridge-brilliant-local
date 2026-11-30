#!/usr/bin/env python3
"""Brilliant Local health monitor: how often each switch is unreachable, from Homebridge's log.

Reads the plugin's debug lines from Homebridge's log file (or the journal if there's no file;
so the plugin's child bridge needs debug logging on) and keeps
hourly per-switch counts in a CSV. Nothing is sent anywhere, and the plugin isn't touched.

    brilliant-health.py collect            add the finished hours since the last run (the timer does this)
    brilliant-health.py report [DAYS]      reliability per switch over the last DAYS days (default 7)
    brilliant-health.py collect --file F   read a saved log file instead of the journal (for testing)

What counts:
  - read ok / read failed: the plugin reads every light every 5 minutes (mesh.pollSeconds); a
    read that got no answer after all its tries is a time the switch was unreachable.
  - command ok / failed: taps and slider moves from Home; failed is what Home shows as No Response.
  - tries without reply: radio messages the switch didn't answer (a retry fixed it if the read or
    command still succeeded).
  - heard / signal: messages heard from the switch and their signal strength.
  - radio helper down, panel agent down: outages that make everything show as No Response.
"""
import csv
import os
import re
import subprocess
import sys
from collections import defaultdict
from datetime import datetime, timedelta

DIR = os.environ.get('BRILLIANT_HEALTH_DIR', os.path.expanduser('~/brilliant-health'))
HOURLY = os.path.join(DIR, 'hourly.csv')
EVENTS = os.path.join(DIR, 'events.csv')
STATE = os.path.join(DIR, 'last-hour')
UNIT = os.environ.get('BRILLIANT_HEALTH_UNIT', 'homebridge')
# Homebridge's own log file (the Homebridge image writes there, not to the journal); the journal
# is read only when this file doesn't exist.
LOGFILE = os.environ.get('BRILLIANT_HEALTH_LOG', '/var/lib/homebridge/homebridge.log')
FIELDS = ['hour', 'switch', 'reads_ok', 'reads_failed', 'cmd_ok', 'cmd_failed',
          'tries', 'tries_no_reply', 'heard', 'rssi_sum', 'rssi_n', 'rssi_min']

ANSI = re.compile(r'\x1b\[[0-9;]*m')
STAMP = re.compile(r'^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)')
# Homebridge's own stamp, in the computer's date format: [11/29/2026, 8:22:11 PM] or
# [29/11/2026, 20:22:11]; which number is the day is worked out from the log (date_order)
HB_STAMP = re.compile(r'^\[(\d{1,2})/(\d{1,2})/(\d{4}),? (\d{1,2}):(\d\d):(\d\d)(?: ?([AP]M))?\]')


def date_order(lines):
    """'dmy' or 'mdy' for Homebridge stamps: a first number above 12 is a day, a second one is;
    if no line tells, a 24-hour clock means day first and AM/PM means month first."""
    clock = None
    for line in lines:
        m = HB_STAMP.match(ANSI.sub('', line))
        if not m:
            continue
        a, b = int(m.group(1)), int(m.group(2))
        if a > 12:
            return 'dmy'
        if b > 12:
            return 'mdy'
        if clock is None:
            clock = 'mdy' if m.group(7) else 'dmy'
    return clock or 'mdy'


def stamp(line, order='mdy'):
    """The line's local time, from a journal or a Homebridge log-file stamp; None if it has none."""
    m = STAMP.match(line)
    try:
        if m:
            return datetime.strptime(m.group(1), '%Y-%m-%dT%H:%M:%S')
        m = HB_STAMP.match(line)
        if not m:
            return None
        mo, d, y, h, mi, se, ap = m.groups()
        if order == 'dmy':
            mo, d = d, mo
        h = int(h) % 12 + (12 if ap == 'PM' else 0) if ap else int(h)
        return datetime(int(y), int(mo), int(d), h, int(mi), int(se))
    except ValueError:
        return None
TIMING = re.compile(r'Mesh timing: "([^"]+)" \(\d+\) (.+?): try (\d+) of (\d+), .*?(no reply within|reply|confirmed)')
HEARD = re.compile(r'Mesh heard: "([^"]+)" \(\d+\) → [^:]+: .*?(?:, signal (-?\d+) dBm)?\.$')
READ_FAILED = re.compile(r'\[([^\]]+)\] Reading the switch \(\d+\) failed')
CMD_OK = re.compile(r'\[([^\]]+)\] (?:On|Off), \d+ ms after Home asked|\[([^\]]+)\] \d+ % confirmed')
CMD_FAILED = re.compile(r"\[([^\]]+)\] Couldn't (?:turn|set)")
RADIO_DOWN = re.compile(r'Mesh: radio helper unavailable')
PANEL_DOWN = re.compile(r'\[([^\]]+)\] Not connected to the panel agent')
# The Brilliant bridge or all of Homebridge (re)starting: connections close on the way down, which
# isn't an outage. (A child bridge's own "shutting down child bridge process" line doesn't say which
# bridge it is, so it isn't used.)
RESTART = re.compile(r'\(Brilliant Local\) is running on port|\[HB Supervisor\].*Started Homebridge|Got SIG[A-Z]+, shutting down Homebridge|\[HB Supervisor\].*Stopping services')
# Setting a panel up from the plugin's Setup tab reinstalls its agent, which drops the connection
SETUP = re.compile(r'Incoming Request: /setup-panel')
RESTART_WINDOW = 90  # seconds around a restart in which "down" lines are the restart itself


def blank(hour, name):
    return {'hour': hour, 'switch': name, 'reads_ok': 0, 'reads_failed': 0, 'cmd_ok': 0, 'cmd_failed': 0,
            'tries': 0, 'tries_no_reply': 0, 'heard': 0, 'rssi_sum': 0, 'rssi_n': 0, 'rssi_min': ''}


def parse(lines, start, end):
    """Counts per (hour, switch) and outage events, for lines stamped in [start, end)."""
    rows, events, debug_hours = {}, [], set()
    order = date_order(lines)
    onoff_ok = {}  # switch -> time its last "read on/off" was answered
    restarts, setups = [], []

    def row(hour, name):
        return rows.setdefault((hour, name), blank(hour, name))

    for raw in lines:
        line = ANSI.sub('', raw.rstrip('\n'))
        t = stamp(line, order)
        if t is None:
            continue
        if not (start <= t < end):
            continue
        hour = t.strftime('%Y-%m-%d %H:00')
        if (m := TIMING.search(line)):
            debug_hours.add(hour)
            r = row(hour, m.group(1))
            r['tries'] += 1
            if m.group(5) == 'no reply within':
                r['tries_no_reply'] += 1
            elif m.group(2).startswith('read'):
                # one read (on/off or level) answered; a poll does both, count on/off only
                if m.group(2) == 'read on/off':
                    r['reads_ok'] += 1
                    onoff_ok[m.group(1)] = t
        elif (m := HEARD.search(line)):
            debug_hours.add(hour)
            r = row(hour, m.group(1))
            r['heard'] += 1
            if m.group(2):
                s = int(m.group(2))
                r['rssi_sum'] += s
                r['rssi_n'] += 1
                r['rssi_min'] = s if r['rssi_min'] == '' else min(r['rssi_min'], s)
        elif (m := READ_FAILED.search(line)):
            # The poll reads on/off, then the level: if on/off was answered just before, the
            # switch was reachable; only the level read failed.
            ok = onoff_ok.get(m.group(1))
            if not (ok and (t - ok).total_seconds() < 30):
                row(hour, m.group(1))['reads_failed'] += 1
        elif (m := CMD_FAILED.search(line)):
            row(hour, m.group(1))['cmd_failed'] += 1
        elif (m := CMD_OK.search(line)):
            row(hour, m.group(1) or m.group(2))['cmd_ok'] += 1
        elif RADIO_DOWN.search(line):
            events.append((t, 'radio helper down', ''))
        elif (m := PANEL_DOWN.search(line)):
            events.append((t, 'panel agent down', m.group(1)))
        elif RESTART.search(line):
            restarts.append(t)
        elif SETUP.search(line):
            setups.append(t)
    def near_restart(t):
        return any(abs((t - r).total_seconds()) <= RESTART_WINDOW for r in restarts)
    def after_setup(t):
        return any(0 <= (t - u).total_seconds() <= RESTART_WINDOW for u in setups)
    events = [(t, e, d) for t, e, d in events if not near_restart(t)
              and not (e == 'panel agent down' and after_setup(t))]
    events += [(u, 'panel setup', '') for u in setups]
    # one restart event per restart (Homebridge and the bridge each log one)
    seen = []
    for r in sorted(restarts):
        if not seen or (r - seen[-1]).total_seconds() > RESTART_WINDOW:
            seen.append(r)
    events += [(r, 'restart', '') for r in seen]
    return rows, sorted((t.isoformat(sep=' '), e, d) for t, e, d in events), debug_hours


def log_lines(start, end):
    if not os.path.exists(LOGFILE):
        return journal(start, end)
    with open(LOGFILE, errors='replace') as f:
        return f.read().splitlines()


def journal(start, end):
    # -a: Homebridge colours its lines, and without it journalctl replaces them with "[blob data]"
    cmd = ['journalctl', '-a', '-u', UNIT, '-o', 'short-iso', '--no-pager', '-q',
           '--since', start.strftime('%Y-%m-%d %H:%M:%S'), '--until', end.strftime('%Y-%m-%d %H:%M:%S')]
    out = subprocess.run(cmd, capture_output=True, text=True, errors='replace')
    if out.returncode != 0 or (not out.stdout.strip() and out.stderr.strip()):
        sys.exit(f'journalctl failed: {out.stderr.strip()}')
    # short-iso stamps carry a zone (2026-11-29T19:00:00-0500); keep the local time part
    return out.stdout.splitlines()


def append(path, fields, rows):
    new = not os.path.exists(path)
    with open(path, 'a', newline='') as f:
        w = csv.writer(f)
        if new:
            w.writerow(fields)
        w.writerows(rows)


def collect(argv):
    os.makedirs(DIR, mode=0o700, exist_ok=True)
    end = datetime.now().replace(minute=0, second=0, microsecond=0)
    if '--file' in argv:
        lines = open(argv[argv.index('--file') + 1], errors='replace').read().splitlines()
        start = datetime(2000, 1, 1)
        end = datetime(2100, 1, 1)
    else:
        try:
            start = datetime.strptime(open(STATE).read().strip(), '%Y-%m-%d %H:%M')
        except (OSError, ValueError):
            start = end - timedelta(hours=1)
        start = max(start, end - timedelta(hours=48))
        if start >= end:
            return
        lines = log_lines(start, end)
    rows, events, debug_hours = parse(lines, start, end)
    if '--file' not in argv:
        # Saved first: a crash below loses this run's hours rather than counting them twice later
        with open(STATE, 'w') as f:
            f.write(end.strftime('%Y-%m-%d %H:%M'))
    append(HOURLY, FIELDS, [[r[k] for k in FIELDS] for _, r in sorted(rows.items())])
    hours = []
    h = start
    while h < end and '--file' not in argv:
        hours.append(h.strftime('%Y-%m-%d %H:00'))
        h += timedelta(hours=1)
    no_debug = [(h, 'no debug data', 'turn debug on for the plugin') for h in hours if h not in debug_hours]
    append(EVENTS, ['time', 'event', 'detail'], events + no_debug)
    print(f'{len(rows)} switch-hour rows, {len(events)} outage events, {len(no_debug)} hours without debug data.')


def report(argv):
    days = int(argv[0]) if argv and argv[0].isdigit() else 7
    since = (datetime.now() - timedelta(days=days)).strftime('%Y-%m-%d %H:00')
    if not os.path.exists(HOURLY):
        sys.exit(f'No data yet in {HOURLY}: the timer adds it every hour.')
    totals = defaultdict(lambda: defaultdict(float))
    hours = set()
    bad_hours = defaultdict(set)
    with open(HOURLY) as f:
        for r in csv.DictReader(f):
            if r['hour'] < since:
                continue
            hours.add(r['hour'])
            t = totals[r['switch']]
            for k in ('reads_ok', 'reads_failed', 'cmd_ok', 'cmd_failed', 'tries', 'tries_no_reply', 'heard', 'rssi_sum', 'rssi_n'):
                t[k] += float(r[k] or 0)
            if r['rssi_min'] != '':
                t['rssi_min'] = min(t.get('rssi_min', 0), float(r['rssi_min']))
            if int(r['reads_failed']) or int(r['cmd_failed']):
                bad_hours[r['switch']].add(r['hour'])
    ev = defaultdict(int)
    if os.path.exists(EVENTS):
        with open(EVENTS) as f:
            for r in csv.DictReader(f):
                if r['time'][:13] >= since[:13]:
                    ev[r['event'] + (f" ({r['detail']})" if r['event'] == 'panel agent down' else '')] += 1
    print(f'Brilliant Local health, last {days} day(s): {len(hours)} hour(s) with data, from {min(hours) if hours else "-"}\n')
    head = f"{'Switch':28} {'reachable':>9} {'unreach.':>8} {'cmds ok':>7} {'failed':>6} {'retry %':>7} {'heard':>6} {'signal avg/min':>14} {'bad hrs':>7}"
    print(head)
    print('-' * len(head))
    for name in sorted(totals):
        t = totals[name]
        reads = t['reads_ok'] + t['reads_failed']
        reach = f"{100 * t['reads_ok'] / reads:.1f}%" if reads else '-'
        retry = f"{100 * t['tries_no_reply'] / t['tries']:.1f}" if t['tries'] else '-'
        sig = f"{t['rssi_sum'] / t['rssi_n']:.0f}/{t['rssi_min']:.0f}" if t['rssi_n'] else '-'
        print(f"{name[:28]:28} {reach:>9} {int(t['reads_failed']):>8} {int(t['cmd_ok']):>7} {int(t['cmd_failed']):>6} "
              f"{retry:>7} {int(t['heard']):>6} {sig:>14} {len(bad_hours[name]):>7}")
    print('\nreachable = 5-minute reads answered; unreach. = reads with no answer after every try (~5 min each);')
    print('failed = Home commands that ended in No Response; bad hrs = hours with any unanswered read or failed command.')
    print('Switches without a light (companions) only show heard and signal.')
    if ev:
        print('\nOutages and restarts: ' + '; '.join(f'{k}: {v}' for k, v in sorted(ev.items())))


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    if cmd == 'collect':
        collect(sys.argv[2:])
    elif cmd == 'report':
        report(sys.argv[2:])
    else:
        sys.exit(__doc__)
