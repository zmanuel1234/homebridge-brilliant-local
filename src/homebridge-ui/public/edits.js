// How the Setup card changes the plugin's settings: plain functions on the settings object, so
// they can be tested against the plugin's own settings check (test/settings-page.test.ts). Each
// keeps every other setting, panel and entry as it is, unknown fields included.
(function (root) {
  'use strict';
  var DEFAULT_PORT = 38765;
  var R = root.BrilliantRanges;

  function mesh(config) {
    if (!config.mesh || typeof config.mesh !== 'object') config.mesh = {};
    return config.mesh;
  }
  function panels(config) {
    if (!config.panels || typeof config.panels !== 'object') config.panels = {};
    if (!Array.isArray(config.panels.devices)) config.panels.devices = [];
    return config.panels;
  }
  function list(value) {
    return Array.isArray(value) ? value : [];
  }
  function sameName(a, b) {
    return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  }

  /** "Panel 1", "Panel 2"…: the first one no panel uses yet, nor any of `also` (names offered already). */
  function freePanelName(config, also) {
    var used = [];
    list(config.panels && config.panels.devices).forEach(function (d) { if (d) used.push(d.name, d.id); });
    used = used.concat(list(also));
    for (var n = 1; ; n++) {
      var name = 'Panel ' + n;
      if (!used.some(function (u) { return sameName(u, name); })) return name;
    }
  }

  /** Whether another panel (not the one at `host`) already has this name. */
  function nameTaken(config, name, host) {
    return list(config.panels && config.panels.devices).some(function (d) {
      return d && d.host !== host && (sameName(d.name, name) || sameName(d.id, name)); // an id is taken too: it keys that panel's accessories
    });
  }

  /** Adds the panel at `host`, or updates it: name, token, port (only kept when not the default). */
  function savePanel(config, host, name, token, port) {
    var p = panels(config);
    var entry = p.devices.find(function (d) { return d && d.host === host; });
    if (!entry) {
      entry = { name: name, host: host };
      p.devices.push(entry);
    }
    // A renamed panel keeps its accessories in Home: the name it had becomes its id
    if (name && entry.name && entry.name !== name && !entry.id) entry.id = entry.name;
    if (name) entry.name = name;
    entry.token = token;
    if (port && port !== DEFAULT_PORT) entry.port = port;
    else delete entry.port;
    p.enabled = true;
    return entry;
  }

  // The settings as text that two copies with the same meaning share, so the page can tell whether anything changed.
  // Homebridge's form fills in the schema's defaults and drops empty text, so both copies get the defaults (`schema`: the
  // plugin's settings schema, when the page could read it) and nothing is kept for a value that is missing, undefined,
  // empty text, an empty list or an empty block (the plugin reads those all the same). Keys are put in order; the order
  // of a list's entries counts (the rules' order does). `platform` and `_bridge` (the child bridge) aren't compared.
  function settingsKey(value, schema) {
    function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
    function plain(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
    function withDefaults(node, v) {
      if (!node || typeof node !== 'object') return v;
      if (node.properties && (v === undefined || plain(v))) {
        var out = Object.assign({}, v || {});
        Object.keys(node.properties).forEach(function (k) {
          var p = node.properties[k];
          if (out[k] === undefined && p && 'default' in p) out[k] = clone(p.default);
          // A tick box with no default (those inside list rows have none: the form would fill a blank row) is off when
          // missing: the form writes false into one it shows, and the plugin reads them all as on only when true.
          else if (out[k] === undefined && p && p.type === 'boolean') out[k] = false;
          else if (out[k] !== undefined || (p && p.properties)) out[k] = withDefaults(p, out[k]);
        });
        return out;
      }
      if (node.items && Array.isArray(v)) return v.map(function (x) { return withDefaults(node.items, x); });
      return v;
    }
    function tidy(v) {
      if (Array.isArray(v)) {
        var items = v.map(tidy).map(function (x) { return x === undefined ? null : x; });
        return items.length ? items : undefined;
      }
      if (plain(v)) {
        var out = {};
        Object.keys(v).sort().forEach(function (k) {
          var t = tidy(v[k]);
          if (t !== undefined && t !== '') out[k] = t;
        });
        return Object.keys(out).length ? out : undefined;
      }
      return v;
    }
    // `platform` and `_bridge` aren't the plugin's settings to the form (it leaves them out of its copy): not compared.
    var top = value;
    if (plain(value)) {
      top = Object.assign({}, value);
      delete top.platform;
      delete top._bridge;
    }
    var t = tidy(withDefaults(schema, top));
    return t === undefined ? '' : JSON.stringify(t);
  }

  /** The switches are on, and read from this keys file. */
  function useKeysFile(config, path) {
    var m = mesh(config);
    m.enabled = true;
    m.keysFile = path;
  }

  /** A light's name in Home: an entry in mesh.lights only when it differs from the app's name. */
  function renameLight(config, address, appName, value) {
    var m = mesh(config);
    var lights = list(m.lights);
    var entry = lights.find(function (l) { return l && l.address === address; });
    var oldName = (entry && entry.name) || appName;
    var name = String(value || '').trim();
    if (name && name !== appName) {
      if (entry) entry.name = name;
      else lights.push({ address: address, name: name });
    } else if (entry) {
      lights.splice(lights.indexOf(entry), 1);
    }
    if (lights.length) m.lights = lights;
    else delete m.lights;
    // A motion sensor named after the light follows it: its stored name (the old default) is dropped, so the default applies.
    var sensor = list(m.motionSensors).find(function (s) { return s && s.address === address; });
    if (sensor && sensor.name === oldName + ' Motion') delete sensor.name;
  }

  /** A switch's motion sensor in Home, on or off. */
  function setMotion(config, address, on) {
    var m = mesh(config);
    var sensors = list(m.motionSensors);
    var at = sensors.findIndex(function (s) { return s && s.address === address; });
    if (on && at < 0) sensors.push({ address: address }); // named after the light, by default
    if (!on && at >= 0) sensors.splice(at, 1);
    if (sensors.length) m.motionSensors = sensors;
    else delete m.motionSensors;
  }

  /** A switch's motion sensor name (the sensor is added if it wasn't shown). */
  function renameMotion(config, address, value, fallback) {
    var m = mesh(config);
    var sensors = list(m.motionSensors);
    var name = String(value || '').trim();
    var sensor = sensors.find(function (s) { return s && s.address === address; });
    var custom = !!name && name !== fallback;
    if (!sensor) {
      if (!custom) return; // the default name for a sensor that isn't listed: nothing to store
      sensor = { address: address };
      sensors.push(sensor);
    }
    // Only a name that isn't the default is stored.
    if (custom) sensor.name = name;
    else delete sensor.name;
    m.motionSensors = sensors;
  }

  /** One of a panel's own lights left out of Home, or not. Listed by the panel's id for it when known (a rename on the panel doesn't bring it back), else by name; either form is found again, case ignored. */
  function setPanelLightHidden(config, host, lightName, hidden, id) {
    var p = panels(config);
    var entry = p.devices.find(function (d) { return d && d.host === host; });
    if (!entry) return;
    var keep = list(entry.hide).filter(function (n) { return !sameName(n, lightName) && !(id && sameName(n, id)); });
    if (hidden) keep.push(id || lightName);
    if (keep.length) entry.hide = keep;
    else delete entry.hide;
  }

  /**
   * Hide entries that are names become the panel's id for each light that has that name,
   * so a rename on the panel doesn't bring it back and two lights with one name can be told apart. True when something changed.
   */
  function hideByIds(config, host, loads) {
    var p = panels(config);
    var entry = p.devices.find(function (d) { return d && d.host === host; });
    if (!entry || !Array.isArray(entry.hide)) return false;
    var changed = false;
    var next = [];
    var add = function (x) {
      if (!next.some(function (y) { return sameName(y, x); })) next.push(x);
      else changed = true;
    };
    entry.hide.forEach(function (n) {
      var byId = loads.some(function (l) { return l.id && sameName(l.id, n); });
      var same = loads.filter(function (l) { return l.id && sameName(l.name, n); });
      // A name becomes the id of every light that has it (two lights with one name: each is then hidden or shown by itself)
      if (byId || !same.length) add(n);
      else {
        changed = true;
        same.forEach(function (l) { add(l.id); });
      }
    });
    if (changed) entry.hide = next;
    return changed;
  }

  /** A panel's own motion sensor shown in Home, or not. */
  function setPanelMotion(config, host, on) {
    var p = panels(config);
    var entry = p.devices.find(function (d) { return d && d.host === host; });
    if (!entry) return;
    if (on) entry.motion = true;
    else delete entry.motion;
  }

  /** A switch left out of Home entirely, or not. */
  function setHidden(config, address, hidden) {
    var m = mesh(config);
    var set = list(m.hide).filter(function (a) { return a !== address; });
    if (hidden) set.push(address);
    set.sort(function (a, b) { return a - b; });
    if (set.length) m.hide = set;
    else delete m.hide;
  }

  /** The radio service's Bluetooth adapter: builtin (the default, so left out), usb or hci0-hci3. */
  function setAdapter(config, value) {
    var m = mesh(config);
    if (value === 'usb' || /^hci[0-3]$/.test(value)) m.adapter = value;
    else delete m.adapter;
  }

  // A one-line summary of the Details tab's last read: how many panels and switches were read, and which weren't
  // (a panel or switch with an error, or never read). `d` is the plugin's details state.
  // A panel's motion sensor as the plugin has seen it live (`m`: { now, since, last }, times ISO; undefined before the plugin saw anything).
  function spanText(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + ' s';
    if (s < 3600) return Math.round(s / 60) + ' min';
    if (s < 86400) return Math.round(s / 3600) + ' h';
    return Math.round(s / 86400) + ' d';
  }
  function motionNowText(m, now) {
    if (!m || m.now === null || m.now === undefined) return m ? 'not reported (the panel is not connected, or does not say)' : 'not seen yet';
    var since = m.since ? Date.parse(m.since) : NaN;
    return (m.now ? 'yes' : 'no') + (isNaN(since) ? '' : ', for ' + spanText(now - since));
  }
  // A switch's value on the Details tab with how old it is: `s` is the switch's entry ({ values, valuesAt, read }), `key` the
  // property. The level and motion change all the time, so they always say when they were read; any value that didn't answer
  // the switch's latest read is marked as older. A file from before per-value times uses the switch's read time.
  var LIVE_KEYS = { motionScore: true, motionDetected: true };
  function switchValueText(s, key, text, now) {
    var v = s && s.values ? s.values[key] : undefined;
    if (v === null || v === undefined) return '–';
    var times = s.valuesAt && typeof s.valuesAt === 'object' && Object.keys(s.valuesAt).length ? s.valuesAt : null;
    // Times per value, but none for this one: it hasn't answered since they were kept (its value is older than that).
    if (times && !times[key]) return text + ' (not answered in recent reads)';
    var at = times ? Date.parse(times[key]) : s.read ? Date.parse(s.read) : NaN;
    var read = s.read ? Date.parse(s.read) : NaN;
    if (!isNaN(at) && !isNaN(read) && read > at) return text + ' (not answered in the last read; from ' + spanText(Math.max(0, now - at)) + ' ago)';
    if (LIVE_KEYS[key] && !isNaN(at)) return text + ' (' + spanText(Math.max(0, now - at)) + ' ago)';
    return text;
  }
  // What the panel's update status says, in words (Brilliant's FirmwareUpdateStatus); 0 (nothing recorded: no attempt, or
  // skipped) and anything unknown say nothing.
  var FIRMWARE_STATUS = {
    1: 'its last update worked',
    2: 'its last update failed',
    3: 'its last update failed and the panel went back to the previous firmware',
    4: 'its last update failed and the panel could not go back to the previous firmware',
    5: 'the panel reports its last update left it unrecoverable',
  };

  // A panel's firmware block (`fw`: { software, since, parts: [{ label, reported, target, status, differs }] }) as table rows,
  // in words. Read only: nothing is started. A target that differs is only the panel's default: it reports one even for a
  // part it doesn't update, so it isn't called an update waiting.
  function firmwareRows(fw) {
    if (!fw) return [];
    var rows = [];
    if (fw.software) {
      var since = fw.since ? new Date(fw.since) : null;
      rows.push(['Panel software', fw.software + (since && !isNaN(since.getTime()) ? ' (since ' + since.toLocaleString() + ')' : '')]);
    }
    (fw.parts || []).forEach(function (p) {
      var text = p.reported || 'not reported';
      var said = FIRMWARE_STATUS[String(p.status)];
      if (said) text += ': ' + said;
      if (p.differs) text += (said ? '; ' : ': ') + "the panel's default target is " + p.target + ' (the panel may not update this part)';
      rows.push([p.label + ' firmware', text]);
    });
    return rows;
  }

  // The mesh switches' firmware as the panels record it, one row per switch: [name, version, build, last updated, note].
  // The panels keep the same records; a switch whose record differs between panels, or whose version differs from most
  // switches', is noted.
  function switchFirmwareRows(panels) {
    var byName = {};
    var order = [];
    (panels || []).forEach(function (p) {
      var list = p && p.firmware && Array.isArray(p.firmware.switches) ? p.firmware.switches : [];
      list.forEach(function (s) {
        if (!s || !s.name) return;
        if (!byName[s.name]) {
          byName[s.name] = [];
          order.push(s.name);
        }
        byName[s.name].push({ panel: p.name, s: s });
      });
    });
    var key = function (s) { return (s.version || '?') + ' / ' + (s.build || '?'); };
    // The version most switches have, if more than half have it (an unreadable one doesn't vote).
    var counts = {};
    var voters = 0;
    order.forEach(function (n) {
      var k = key(byName[n][0].s);
      if (k === '? / ?') return;
      counts[k] = (counts[k] || 0) + 1;
      voters++;
    });
    var common = Object.keys(counts).filter(function (k) { return counts[k] * 2 > voters; })[0];
    return order.map(function (n) {
      var seen = byName[n];
      var s = seen[0].s;
      var notes = [];
      if (seen.some(function (x) { return key(x.s) !== key(s); })) notes.push('the panels record different versions: ' + seen.map(function (x) { return x.panel + ' ' + key(x.s); }).join(', '));
      else if (common && key(s) !== '? / ?' && key(s) !== common) notes.push('differs from most switches (' + common + ')');
      var at = s.updatedAt ? new Date(s.updatedAt) : null;
      return [n, s.version || '–', s.build || '–', at && !isNaN(at.getTime()) ? at.toLocaleDateString() : 'not recorded', notes.join('; ')];
    });
  }

  function lastMotionText(m, now) {
    if (m && m.now === true) return 'now';
    var last = m && m.last ? Date.parse(m.last) : NaN;
    if (isNaN(last)) return 'none seen since the plugin started';
    return spanText(now - last) + ' ago (' + new Date(last).toLocaleTimeString() + ')';
  }

  // A panel's motion level as it pushes it (`m`: its live motion, `sensor`: the last read of its settings). The panel only
  // reports it while its own motion level reporting is on; the level steps, so it shows how long it has been at this value.
  function panelLevelText(m, sensor, now) {
    if (m && typeof m.level === 'number' && isFinite(m.level)) {
      var at = m.levelAt ? Date.parse(m.levelAt) : NaN;
      return String(Math.round(m.level * 10) / 10) + (isNaN(at) ? '' : ', for ' + spanText(Math.max(0, now - at)));
    }
    // Its live motion says the panel is not connected: the last read's settings say nothing about why there is no level now.
    if (m && (m.now === null || m.now === undefined)) return 'not reported (the panel is not connected, or does not say)';
    if (sensor && sensor.levelOn === true) return 'not reported yet (if this stays, install the agent again on the Setup tab)';
    if (sensor && sensor.levelOn === false) return 'not reported: Motion level reporting is off (Sensors & tuning tab, The panels\' own settings)';
    return 'not reported';
  }

  // A panel's motion level reporting as its row on the Sensors & tuning tab says it: whether the plugin keeps it on
  // (the level log and "keep the panels' motion level reporting on" are on in the settings), and whether you paused that
  // by turning it off on this page.
  function motionLevelStateText(on, config, pausedHere) {
    var mesh = (config && config.mesh) || {};
    var keeping = mesh.logSensorLevels === true && mesh.keepPanelLevels !== false;
    if (on) return keeping ? 'on, kept on while the level log is on' : 'on (the panel turns it off after 5 minutes)';
    if (!keeping) return 'off';
    // Paused is only known for a Turn off pressed on this page since it was opened (the plugin pauses at the press, as here):
    // otherwise it may still be paused from an earlier visit, so that is said too.
    return pausedHere ? 'off, paused: you turned it off here (Turn on keeps it on again)' : 'off (the plugin turns it on again within seconds, unless it was turned off on this tab; Turn on keeps it on)';
  }

  function detailsSummary(d) {
    var panels = d && Array.isArray(d.panels) ? d.panels : [];
    var switches = d && Array.isArray(d.switches) ? d.switches : [];
    var panelOk = function (p) { return !!(p && !p.error && p.details); };
    var switchOk = function (x) { return !!(x && !x.error && x.read); };
    var count = function (list, ok, one, many) {
      return list.filter(ok).length + ' of ' + list.length + ' ' + (list.length === 1 ? one : many);
    };
    var parts = [];
    if (panels.length) parts.push(count(panels, panelOk, 'panel', 'panels'));
    if (switches.length) parts.push(count(switches, switchOk, 'switch', 'switches'));
    var missing = panels.filter(function (p) { return !panelOk(p); }).map(function (p) { return p.name + ' (panel)'; })
      .concat(switches.filter(function (x) { return !switchOk(x); }).map(function (x) { return x.name; }));
    return { text: parts.length ? 'Read ' + parts.join(' and ') + '.' : '', missing: missing };
  }

  // Each panel's last read time, by name (server timestamps, so no clock of the browser is involved), and whether every
  // panel has been read again since then (or has an error): how the page knows the plugin has re-read the panels.
  function panelReads(d) {
    var out = {};
    (d && Array.isArray(d.panels) ? d.panels : []).forEach(function (p) { if (p) out[p.name] = p.read || null; });
    return out;
  }
  function panelsReadSince(before, d) {
    var panels = d && Array.isArray(d.panels) ? d.panels : [];
    return panels.every(function (p) { return !p || !!p.error || (p.read || null) !== (before[p.name] || null); });
  }

  // The status light the panel stores for the switch of one of its lights (raw, 0-1000), from the agent's list of everything it
  // stores (`meshAll`): the light is found by name, its switch by the id prefix they share. Null when it can't be told apart.
  function panelLedOfLight(meshAll, lightName) {
    if (!Array.isArray(meshAll)) return null;
    var PREFIX = 'switch_config:';
    var isSwitch = function (m) { return m && m.device === 'ble_mesh' && String(m.id).indexOf(PREFIX) === 0; };
    var vars = function (m) { return Array.isArray(m.vars) ? m.vars : []; };
    var lights = meshAll.filter(function (m) {
      return m && m.device === 'ble_mesh' && !isSwitch(m) && m.name === lightName && vars(m).some(function (v) { return v.k === 'motion_low_threshold'; });
    });
    if (lights.length !== 1) return null;
    var owners = meshAll.filter(function (m) {
      var prefix = isSwitch(m) ? String(m.id).slice(PREFIX.length) : '';
      return prefix.length >= 16 && String(lights[0].id).indexOf(prefix) === 0;
    });
    if (owners.length !== 1) return null;
    var led = vars(owners[0]).find(function (v) { return v.k === 'status_light_max_brightness'; });
    var n = led ? Number(led.v) : NaN;
    return isFinite(n) ? n : null;
  }

  // The rows of "the panel's own stored copy of each light": one per light record, with the switch that holds it and that switch's status light,
  // matched by the ids the panel stores (a switch's id is the start of its light's id), never by name: two records can share a name
  // (a companion's line record and the real light). `d` is a panel's details; without the full list (an older agent) the plain list is used, by name.
  function panelLightRows(d) {
    if (!d) return [];
    var PREFIX = 'switch_config:';
    var all = Array.isArray(d.meshAll) ? d.meshAll : [];
    var vars = function (m) { return Array.isArray(m.vars) ? m.vars : []; };
    var get = function (m, k) { return vars(m).find(function (v) { return v.k === k; }); };
    var isSwitch = function (m) { return m && m.device === 'ble_mesh' && String(m.id).indexOf(PREFIX) === 0; };
    var switches = all.filter(isSwitch);
    var lights = all.filter(function (m) { return m && m.device === 'ble_mesh' && !isSwitch(m) && (get(m, 'motion_low_threshold') || get(m, 'motion_high_threshold')); });
    // A number within a range, or null (the panel's text is shown only when it is a plain number).
    var num = function (v, low, high) {
      if (!v || typeof v.v !== 'string' || !/^\s*-?\d+(\.\d+)?\s*$/.test(v.v)) return null;
      var n = Number(v.v);
      return n >= low && n <= high ? n : null;
    };
    var rows = lights.map(function (m) {
      var owners = switches.filter(function (x) {
        var prefix = String(x.id).slice(PREFIX.length);
        return prefix.length >= 16 && String(m.id).indexOf(prefix) === 0;
      });
      var owner = owners.length === 1 ? owners[0] : null;
      var low = get(m, 'motion_low_threshold');
      var high = get(m, 'motion_high_threshold');
      return { name: m.name || m.id, owner: owner ? (owner.name || (get(owner, 'display_name') || {}).v || null) : null, low: num(low, 0, 255), high: num(high, 0, 255), led: owner ? num(get(owner, 'status_light_max_brightness'), 0, 1000) : null, lowSet: !!(low && low.s), highSet: !!(high && high.s) };
    });
    // The plain list holds every light the panel has; the full list can be cut short by the agent (its size limits), so a light
    // it lacks is still shown (by name, without its switch), never dropped.
    var have = {};
    for (var i = 0; i < rows.length; i++) have[rows[i].name] = (have[rows[i].name] || 0) + 1;
    var seen = {};
    var plain = Array.isArray(d.meshLights) ? d.meshLights : [];
    for (var j = 0; j < plain.length; j++) {
      var m = plain[j];
      seen[m.name] = (seen[m.name] || 0) + 1;
      if (seen[m.name] <= (have[m.name] || 0)) continue;
      rows.push({ name: m.name, owner: null, low: m.low, high: m.high, led: have[m.name] ? null : panelLedOfLight(d.meshAll, m.name), lowSet: !!m.lowSet, highSet: !!m.highSet });
    }
    return rows;
  }

  // The panel's own settings that can be changed from the page, as the panel shows them: the motion thresholds from its sensor
  // readings, the rest from its own entries (`panelAll`). A number is null when the panel didn't show it (an older agent, say).
  var PANEL_SELF = [
    { key: 'motionLow', label: 'Motion: no motion below', min: R.motionThreshold.min, max: R.motionThreshold.max },
    { key: 'motionHigh', label: 'Motion: motion above', min: R.motionThreshold.min, max: R.motionThreshold.max },
    // On or off (1 or 0): shown with a button, not a number box.
    { key: 'motionScore', label: 'Motion level reporting', min: R.motionLevelReporting.min, max: R.motionLevelReporting.max, toggle: true },
    { key: 'brightness', label: 'Screen brightness', min: R.screenBrightness.min, max: R.screenBrightness.max, entry: 'hardware_peripheral', variable: 'screen_brightness' },
    { key: 'mediaVolume', label: 'Media volume', min: R.volume.min, max: R.volume.max, entry: 'hardware_peripheral', variable: 'output_volume' },
    { key: 'alertVolume', label: 'Alert volume', min: R.volume.min, max: R.volume.max, entry: 'hardware_peripheral', variable: 'alert_volume' },
  ];
  // Does a change that took still decide what the page shows? Until the panel has been read again well after the change
  // (a reading already under way during the change can finish later and show a half-done state). `kept`: { read, until }.
  function selfShownCurrent(kept, read) {
    if (!kept) return false;
    if (kept.until) return !(read && Number.isFinite(Date.parse(read)) ? Date.parse(read) > kept.until : !!read);
    return (read || null) === kept.read;
  }
  function panelSelfValues(d) {
    var out = {};
    var sensor = d && d.sensor ? d.sensor : {};
    PANEL_SELF.forEach(function (r) {
      var v = null;
      if (r.key === 'motionLow') v = sensor.low;
      else if (r.key === 'motionHigh') v = sensor.high;
      else if (r.key === 'motionScore') v = sensor.levelOn === true ? 1 : sensor.levelOn === false ? 0 : null;
      else if (d && Array.isArray(d.panelAll)) {
        d.panelAll.forEach(function (e) {
          if (e && e.id === r.entry && Array.isArray(e.vars)) e.vars.forEach(function (x) { if (x && x.k === r.variable) { var n = Number(x.v); v = x.v !== '' && Number.isFinite(n) ? n : null; } });
        });
      }
      out[r.key] = typeof v === 'number' && Number.isFinite(v) ? v : null;
    });
    return out;
  }


  // ---- motion rules (the Rules tab is the one place for them)

  function rulesCfg(config) {
    if (!config.motionRules || typeof config.motionRules !== 'object') config.motionRules = {};
    if (!Array.isArray(config.motionRules.rules)) config.motionRules.rules = [];
    return config.motionRules;
  }
  function ruleAt(config, i) {
    var r = rulesCfg(config).rules[i];
    if (!r || typeof r !== 'object') throw new Error('no such rule');
    if (!Array.isArray(r.profiles)) r.profiles = [];
    return r;
  }
  function profileAt(config, i, j) {
    var p = ruleAt(config, i).profiles[j];
    if (!p || typeof p !== 'object') throw new Error('no such profile');
    if (!Array.isArray(p.sensors)) p.sensors = [];
    return p;
  }
  function setRulesEnabled(config, on) {
    rulesCfg(config).enabled = !!on;
  }
  /** A new rule for a light, off nothing: one profile that listens to no sensor yet and switches on at 100 %. */
  function addRule(config, light) {
    rulesCfg(config).rules.push({ light: light || '', mode: 'auto', holdMinutes: 5, offAfterManual: false, profiles: [{ name: 'Motion', sensors: [], when: 'always', brightness: 100 }] });
  }
  function removeRule(config, i) {
    ruleAt(config, i);
    rulesCfg(config).rules.splice(i, 1);
  }
  /** One field of a rule; an empty box means "the default" (the field is taken out). */
  function setRuleField(config, i, key, value) {
    if (['light', 'mode', 'holdMinutes', 'stayOffMinutes', 'offAfterManual', 'preview', 'dimPercent', 'dimSeconds', 'rampMinutes', 'rampHand', 'handOnPercent', 'handOnFollowsProfile'].indexOf(key) < 0) throw new Error('not a rule setting');
    var r = ruleAt(config, i);
    if (value === '' || value === null || value === undefined || ((key === 'handOnFollowsProfile' || key === 'rampHand') && value === false)) delete r[key];
    else r[key] = key === 'holdMinutes' || key === 'stayOffMinutes' || key === 'dimPercent' || key === 'dimSeconds' || key === 'rampMinutes' || key === 'handOnPercent' ? Number(value) : value;
    if (key === 'rampMinutes' && (value === '' || value === null || value === undefined)) delete r.rampHand;
  }
  /** A new profile: blank, or (from = the place of an existing profile) a copy of that one. */
  function addProfile(config, i, from) {
    var r = ruleAt(config, i);
    var src = typeof from === 'number' ? r.profiles[from] : undefined;
    if (src && typeof src === 'object') {
      var copy = JSON.parse(JSON.stringify(src));
      copy.name = (src.name ? src.name : 'Profile') + ' (copy)';
      r.profiles.push(copy);
      return;
    }
    r.profiles.push({ name: 'Profile ' + (r.profiles.length + 1), sensors: [], when: 'always', brightness: 100 });
  }
  /** A copy of a rule for another light: no light yet (one rule per light) and a preview, so nothing is switched until it is checked. */
  function duplicateRule(config, i) {
    var r = ruleAt(config, i);
    var copy = JSON.parse(JSON.stringify(r));
    copy.light = '';
    copy.preview = true;
    rulesCfg(config).rules.push(copy);
  }
  var CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
  /** What is wrong with a value for a rule or profile field ('' when it is fine), worded for the box it came from. Empty is allowed only where "the default" applies. */
  function checkField(key, value) {
    var v = value === null || value === undefined ? '' : String(value).trim();
    if (key === 'brightness') return /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 100 ? '' : 'Brightness is a whole number from 1 to 100.';
    if (key === 'stayOffMinutes') return v === '' || (isFinite(Number(v)) && Number(v) >= 0.5 && Number(v) <= 720) ? '' : 'Stay-off time is from 0.5 to 720 minutes (or empty).';
    if (key === 'handOnPercent') return v === '' || (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 100) ? '' : 'The level is a whole number from 1 to 100 (or empty).';
    if (key === 'holdMinutes') return v !== '' && isFinite(Number(v)) && Number(v) >= 0.5 && Number(v) <= 720 ? '' : 'Quiet time is from 0.5 to 720 minutes.';
    if (key === 'dimPercent') return /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 99 ? '' : 'Dim level is a whole number from 1 to 99.';
    if (key === 'rampMinutes') return v === '' || (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 60) ? '' : 'The change time is a whole number of minutes from 1 to 60 (or empty).';
    if (key === 'dimSeconds') return v !== '' && isFinite(Number(v)) && Number(v) >= 5 && Number(v) <= 300 ? '' : 'Dim time is from 5 to 300 seconds.';
    if (key === 'smoothing.scale') return v === '' || ['geometric', 'linear', 'lightness'].indexOf(v) >= 0 ? '' : 'Pick one of the scales.';
    if (key === 'smoothing.ease') return v === '' || ['none', 'in', 'out', 'inOut'].indexOf(v) >= 0 ? '' : 'Pick one of the easings.';
    if (key === 'smoothing.power') return v === '' || (isFinite(Number(v)) && Number(v) >= 1 && Number(v) <= 6) ? '' : 'The strength is a number from 1 to 6 (or empty).';
    if (key === 'smoothing.stepSeconds') return v === '' || (/^\d+$/.test(v) && Number(v) >= 5 && Number(v) <= 120) ? '' : 'Seconds between steps: a whole number from 5 to 120 (or empty).';
    if (key === 'smoothing.maxStep') return v === '' || (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 20) ? '' : 'The largest step is a whole number from 1 to 20 (or empty).';
    if (key === 'from' || key === 'to') return CLOCK.test(v) ? '' : 'Pick a time.';
    return '';
  }
  /** Whether clock window q holds every minute of clock window p (only checked when neither carries over midnight, so a day never changes under it). */
  function clockHolds(q, p) {
    var qf = clockMinutes(q.from);
    var qt = clockMinutes(q.to);
    var pf = clockMinutes(p.from);
    var pt = clockMinutes(p.to);
    if (qf < 0 || qt < 0 || pf < 0 || pt < 0 || qf >= qt || pf >= pt) return false;
    return qf <= pf && pt <= qt;
  }
  /** Whether the plugin keeps a line: a known "when", two different clock times for a clock line, and at least one sensor (the others are left out, with an error in the log). */
  function lineKept(p) {
    var when = p.when || 'always';
    if (when !== 'always' && when !== 'sun' && when !== 'day' && when !== 'clock') return false;
    if (list(p.sensors).length === 0) return false;
    if (when === 'clock') {
      var f = clockMinutes(p.from);
      var t = clockMinutes(p.to);
      if (f < 0 || t < 0 || f === t) return false;
    }
    return true;
  }
  /** Whether an earlier profile always wins over profile j (same or more sensors, a window that covers it), so j can never apply: the place of that profile, or -1. */
  function shadowedBy(config, i, j) {
    var ps = ruleAt(config, i).profiles;
    var p = ps[j];
    if (!p) return -1;
    var mine = list(p.sensors).map(function (n) { return String(n).trim().toLowerCase(); });
    for (var k = 0; k < j; k++) {
      var q = ps[k];
      if (!q || !lineKept(q)) continue; // a blank form row, or a line the plugin leaves out, covers nothing
      var theirs = list(q.sensors).map(function (n) { return String(n).trim().toLowerCase(); });
      var qd = list(q.days);
      var pd = list(p.days);
      if (qd.length > 0 && (pd.length === 0 || !pd.every(function (d) { return qd.indexOf(d) >= 0; }))) continue;
      var qw = q.when || 'always';
      var pw = p.when || 'always';
      if (pw === 'clock' && clockMinutes(p.from) > clockMinutes(p.to) && qd.length > 0) continue; // the days of a window over midnight move to the day it started
      if (pw === 'sun' && qw !== 'sun' && qd.length > 0) continue; // so do a sunset to sunrise line's (its small hours count for the evening before)
      var covers = qw === 'always' || (qw === pw && (qw !== 'clock' || (q.from === p.from && q.to === p.to) || clockHolds(q, p)));
      if (covers && mine.length > 0 && mine.every(function (n) { return theirs.indexOf(n) >= 0; })) return k;
    }
    return -1;
  }
  /** The minutes of the day (0 to 1439) of an "HH:MM" time, or -1. */
  function clockMinutes(v) {
    var m = /^\s*([01]?\d|2[0-3]):([0-5]\d)\s*$/.exec(String(v));
    return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
  }
  function clockWords(v) {
    var m = clockMinutes(v);
    var h = Math.floor(m / 60);
    return (h % 12 === 0 ? 12 : h % 12) + (m % 60 ? ':' + String(m % 60).padStart(2, '0') : '') + (h < 12 ? ' AM' : ' PM');
  }
  /**
   * What is wrong, or probably not meant, in one line of a rule, as plain sentences for the card: level 'warn' (shown in red) or 'info' (grey): a window that carries
   * over midnight, days next to a sunrise or sunset window, a line no earlier line leaves a chance, a clock window missing a time, a line
   * with no sensor. Nothing here stops a line from working as it does today; it only says what it will do.
   */
  function lineNotes(config, i, j) {
    var p = ruleAt(config, i).profiles[j];
    var out = [];
    if (!p) return out;
    var when = p.when || 'always';
    var days = list(p.days).filter(function (d, k, a) { return a.indexOf(d) === k; });
    if (days.length >= 7) days = [];
    if (when !== 'always' && when !== 'sun' && when !== 'day' && when !== 'clock') out.push({ level: 'warn', text: 'The "when" of this line (' + String(when) + ') is not one the plugin knows, so it leaves the line out (and logs an error).' });
    if (when === 'clock') {
      var from = clockMinutes(p.from);
      var to = clockMinutes(p.to);
      if (from < 0 || to < 0) out.push({ level: 'warn', text: 'This line needs a From and an Until time: until it has both, the plugin leaves it out (and logs an error).' });
      else if (from === to) out.push({ level: 'warn', text: 'From and Until are the same time, so the plugin leaves this line out (and logs an error). Pick two different times, or choose "All day".' });
      else if (from > to) {
        var hours = (1440 - from + to) / 60;
        var span = clockWords(p.from) + ' until ' + clockWords(p.to) + ' the next day (' + (Math.round(hours * 10) / 10) + ' hours)';
        if (hours > 12) out.push({ level: 'warn', text: 'This line carries over midnight: ' + span + '. If you meant a window within one day, From and Until are probably the wrong way round.' + (days.length ? ' Its days count for the day it started.' : '') });
        else out.push({ level: 'info', text: 'Carries over midnight: ' + span + '.' + (days.length ? ' Its days count for the day it started.' : '') });
      }
    }
    if (when === 'sun' && days.length > 0) out.push({ level: 'info', text: 'Its days count for the evening a night starts: the hours after midnight, until sunrise, belong to the day before.' });
    if (list(p.sensors).length === 0) out.push({ level: 'warn', text: 'No sensor is chosen, so the plugin leaves this line out: it never switches the light.' });
    var cover = shadowedBy(config, i, j);
    if (cover >= 0) out.push({ level: 'warn', text: 'This line is never used: line ' + (cover + 1) + ' above already covers these sensors at these times.' });
    return out;
  }
  /** Ticks or unticks a day (0 Sunday to 6 Saturday) in a profile; all seven or none is the same as every day, so the setting is taken out. */
  function setProfileDay(config, i, j, day, on) {
    var p = profileAt(config, i, j);
    var days = list(p.days).filter(function (d) { return d !== day; });
    if (on) days.push(day);
    days.sort(function (a, b) { return a - b; });
    if (days.length === 0 || days.length >= 7) delete p.days;
    else p.days = days;
  }
  /** "Pick the days" starts as Monday to Saturday so the day boxes show; the Weekdays and Weekends choices set Monday to Friday and Saturday and Sunday. */
  function setProfileDays(config, i, j, days) {
    var p = profileAt(config, i, j);
    if (!days || days.length === 0 || days.length >= 7) delete p.days;
    else p.days = days.slice().sort(function (a, b) { return a - b; });
  }
  /** More lights that follow the same rule (one rule per light, so none may repeat the rule's own light). */
  function addAlsoLight(config, i, light) {
    var r = ruleAt(config, i);
    var have = list(r.alsoLights);
    if (light && !sameName(r.light, light) && !have.some(function (l) { return sameName(l, light); })) have.push(light);
    r.alsoLights = have;
  }
  function removeAlsoLight(config, i, light) {
    var r = ruleAt(config, i);
    var left = list(r.alsoLights).filter(function (l) { return !sameName(l, light); });
    if (left.length) r.alsoLights = left;
    else delete r.alsoLights;
  }
  /** A motion input: a switch in Home that something else can turn on. Names are unique (case aside), at most 16. */
  function addInput(config, name) {
    var n = String(name || '').trim();
    if (!n) throw new Error('Type a name first.');
    if (n.length > 100) throw new Error('That name is too long (at most 100 characters).');
    var cfg = rulesCfg(config);
    var have = list(cfg.inputs);
    if (have.some(function (x) { return sameName(x, n); })) throw new Error(n + ' is already in the list (names are not case-sensitive).');
    if (have.length >= 16) throw new Error('At most 16 inputs.');
    have.push(n);
    cfg.inputs = have;
  }
  /** The lines that listen to a sensor name, as "Light: line" (the rule's light and the line's name). */
  function linesUsing(config, name) {
    var out = [];
    list(rulesCfg(config).rules).forEach(function (r) {
      list(r && r.profiles).forEach(function (p, j) {
        if (list(p && p.sensors).some(function (s) { return sameName(s, name); })) out.push(String((r && r.light) || '?') + ' (' + (p && p.name ? 'line "' + p.name + '"' : 'line ' + (j + 1)) + ')');
      });
    });
    return out;
  }
  /** Takes an input away; with `fromLines` also off every line that listens to it (otherwise those lines quietly stop matching). */
  function removeInput(config, name, fromLines) {
    var cfg = rulesCfg(config);
    if (fromLines) {
      list(cfg.rules).forEach(function (r) {
        list(r && r.profiles).forEach(function (p) {
          if (p && Array.isArray(p.sensors)) p.sensors = p.sensors.filter(function (s) { return !sameName(s, name); });
        });
      });
    }
    var left = list(cfg.inputs).filter(function (x) { return !sameName(x, name); });
    if (left.length) cfg.inputs = left;
    else delete cfg.inputs;
  }
  // The shape of a gradual change (the same maths as src/rules/curve.ts; a test keeps the two equal).
  var SMOOTHING_KEYS = ['scale', 'ease', 'power', 'stepSeconds', 'maxStep'];
  var SMOOTHING_DEFAULT = { scale: 'geometric', ease: 'none', power: 2, stepSeconds: 10 };
  function easeTime(ease, power, t) {
    var x = Math.min(1, Math.max(0, t));
    var p = Math.min(6, Math.max(1, power));
    if (ease === 'in') return Math.pow(x, p);
    if (ease === 'out') return 1 - Math.pow(1 - x, p);
    if (ease === 'inOut') return x < 0.5 ? 0.5 * Math.pow(2 * x, p) : 1 - 0.5 * Math.pow(2 * (1 - x), p);
    return x;
  }
  function toLightness(percent) {
    var y = Math.max(0, percent) / 100;
    return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
  }
  function fromLightness(l) {
    return (l > 8 ? Math.pow((l + 16) / 116, 3) : l / 903.3) * 100;
  }
  function curveLevel(sm, from, to, fraction) {
    if (fraction >= 1) return to;
    var t = easeTime(sm.ease, sm.power, fraction);
    var a = Math.max(1, from);
    var b = Math.max(1, to);
    var level;
    if (sm.scale === 'linear') level = a + (b - a) * t;
    else if (sm.scale === 'lightness') level = fromLightness(toLightness(a) + (toLightness(b) - toLightness(a)) * t);
    else level = a * Math.pow(b / a, t);
    return Math.min(100, Math.max(1, Math.round(level)));
  }
  /** What a rule's change really uses: its own settings, then the default for all rules, then the built-in one. */
  function effectiveSmoothing(config, i) {
    var out = Object.assign({}, SMOOTHING_DEFAULT);
    var layers = [rulesCfg(config).smoothing, i === null || i === undefined ? undefined : ruleAt(config, i).smoothing];
    layers.forEach(function (layer) {
      if (!layer) return;
      SMOOTHING_KEYS.forEach(function (k) { if (layer[k] !== undefined && layer[k] !== '') out[k] = layer[k]; });
    });
    return out;
  }
  /** One setting of the smoothing, for a rule (i = its place) or for all rules (i = null); empty takes it out, and an empty block goes too. */
  function setSmoothing(config, i, key, value) {
    if (SMOOTHING_KEYS.indexOf(key) < 0) throw new Error('not a smoothing setting');
    var bad = checkField('smoothing.' + key, value);
    if (bad) throw new Error(bad);
    var target = i === null ? rulesCfg(config) : ruleAt(config, i);
    var v = value === null || value === undefined ? '' : String(value).trim();
    if (v === '') {
      if (target.smoothing) delete target.smoothing[key];
    } else {
      if (!target.smoothing || typeof target.smoothing !== 'object') target.smoothing = {};
      target.smoothing[key] = key === 'scale' || key === 'ease' ? v : Number(v);
    }
    if (target.smoothing && !Object.keys(target.smoothing).length) delete target.smoothing;
  }
  /** The place for sunset and sunrise: both numbers or neither (empty boxes take the setting out). */
  function setLocation(config, latitude, longitude) {
    var cfg = rulesCfg(config);
    var a = String(latitude === undefined || latitude === null ? '' : latitude).trim();
    var b = String(longitude === undefined || longitude === null ? '' : longitude).trim();
    if (!a && !b) {
      delete cfg.latitude;
      delete cfg.longitude;
      return;
    }
    if (!a || !b) throw new Error('give both latitude and longitude, or neither');
    var lat = Number(a);
    var lon = Number(b);
    if (!isFinite(lat) || lat < -90 || lat > 90) throw new Error('latitude is a number from -90 to 90');
    if (!isFinite(lon) || lon < -180 || lon > 180) throw new Error('longitude is a number from -180 to 180');
    cfg.latitude = lat;
    cfg.longitude = lon;
  }
  function removeProfile(config, i, j) {
    profileAt(config, i, j);
    ruleAt(config, i).profiles.splice(j, 1);
  }
  /** Moves a profile up (-1) or down (1): the first profile that fits wins, so the order matters. */
  function moveProfile(config, i, j, by) {
    profileAt(config, i, j);
    var ps = ruleAt(config, i).profiles;
    var k = j + (by < 0 ? -1 : 1);
    if (k < 0 || k >= ps.length) return;
    var t = ps[j];
    ps[j] = ps[k];
    ps[k] = t;
  }
  function setProfileField(config, i, j, key, value) {
    if (['name', 'when', 'from', 'to', 'brightness', 'holdMinutes'].indexOf(key) < 0) throw new Error('not a profile setting');
    var p = profileAt(config, i, j);
    if (value === '' || value === null || value === undefined) delete p[key];
    else p[key] = key === 'brightness' ? Math.round(Number(value)) : key === 'holdMinutes' ? Number(value) : value;
  }
  /** Ticks or unticks a sensor (by the name the plugin gives it) in a profile. */
  function setProfileSensor(config, i, j, name, on) {
    var p = profileAt(config, i, j);
    var has = p.sensors.some(function (s) { return sameName(s, name); });
    if (on && !has) p.sensors.push(name);
    if (!on) p.sensors = p.sensors.filter(function (s) { return !sameName(s, name); });
  }
  /** Whether a profile listens to a sensor (the settings may name it by address). */
  function profileHasSensor(p, sensor) {
    var names = list(sensor.names).concat([sensor.name]);
    return list(p && p.sensors).some(function (s) { return String(s).trim() === String(sensor.address) || names.some(function (n) { return sameName(s, n); }); });
  }

  root.BrilliantEdits = {
    rulesCfg: rulesCfg,
    setRulesEnabled: setRulesEnabled,
    addRule: addRule,
    removeRule: removeRule,
    setRuleField: setRuleField,
    addProfile: addProfile,
    duplicateRule: duplicateRule,
    checkField: checkField,
    shadowedBy: shadowedBy,
    lineNotes: lineNotes,
    removeProfile: removeProfile,
    addInput: addInput,
    removeInput: removeInput,
    linesUsing: linesUsing,
    setLocation: setLocation,
    setSmoothing: setSmoothing,
    effectiveSmoothing: effectiveSmoothing,
    curveLevel: curveLevel,
    setProfileDay: setProfileDay,
    setProfileDays: setProfileDays,
    addAlsoLight: addAlsoLight,
    removeAlsoLight: removeAlsoLight,
    moveProfile: moveProfile,
    setProfileField: setProfileField,
    setProfileSensor: setProfileSensor,
    profileHasSensor: profileHasSensor,
    PANEL_SELF: PANEL_SELF,
    panelSelfValues: panelSelfValues,
    selfShownCurrent: selfShownCurrent,
    panelLedOfLight: panelLedOfLight,
    panelLightRows: panelLightRows,
    panelReads: panelReads,
    panelsReadSince: panelsReadSince,
    detailsSummary: detailsSummary,
    motionNowText: motionNowText,
    switchValueText: switchValueText,
    firmwareRows: firmwareRows,
    switchFirmwareRows: switchFirmwareRows,
    lastMotionText: lastMotionText,
    panelLevelText: panelLevelText,
    motionLevelStateText: motionLevelStateText,
    DEFAULT_PORT: DEFAULT_PORT,
    freePanelName: freePanelName,
    nameTaken: nameTaken,
    savePanel: savePanel,
    settingsKey: settingsKey,
    useKeysFile: useKeysFile,
    renameLight: renameLight,
    setMotion: setMotion,
    setHidden: setHidden,
    renameMotion: renameMotion,
    setPanelLightHidden: setPanelLightHidden,
    hideByIds: hideByIds,
    setPanelMotion: setPanelMotion,
    setAdapter: setAdapter,
  };
})(globalThis);
