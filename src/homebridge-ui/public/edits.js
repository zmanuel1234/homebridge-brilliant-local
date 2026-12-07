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

  // The panel's own settings that can be changed from the page, as the panel shows them: the motion thresholds from its sensor
  // readings, the rest from its own entries (`panelAll`). A number is null when the panel didn't show it (an older agent, say).
  var PANEL_SELF = [
    { key: 'motionLow', label: 'Motion: no motion below', min: R.motionThreshold.min, max: R.motionThreshold.max },
    { key: 'motionHigh', label: 'Motion: motion above', min: R.motionThreshold.min, max: R.motionThreshold.max },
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
      else if (d && Array.isArray(d.panelAll)) {
        d.panelAll.forEach(function (e) {
          if (e && e.id === r.entry && Array.isArray(e.vars)) e.vars.forEach(function (x) { if (x && x.k === r.variable) { var n = Number(x.v); v = x.v !== '' && Number.isFinite(n) ? n : null; } });
        });
      }
      out[r.key] = typeof v === 'number' && Number.isFinite(v) ? v : null;
    });
    return out;
  }


  // ---- motion rules (the Rules tab edits the same settings as the Settings tab's form)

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
    if (['light', 'mode', 'holdMinutes', 'offAfterManual', 'preview'].indexOf(key) < 0) throw new Error('not a rule setting');
    var r = ruleAt(config, i);
    if (value === '' || value === null || value === undefined) delete r[key];
    else r[key] = key === 'holdMinutes' ? Number(value) : value;
  }
  function addProfile(config, i) {
    var r = ruleAt(config, i);
    r.profiles.push({ name: 'Profile ' + (r.profiles.length + 1), sensors: [], when: 'always', brightness: 100 });
  }
  function removeProfile(config, i, j) {
    profileAt(config, i, j);
    ruleAt(config, i).profiles.splice(j, 1);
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
    removeProfile: removeProfile,
    setProfileField: setProfileField,
    setProfileSensor: setProfileSensor,
    profileHasSensor: profileHasSensor,
    PANEL_SELF: PANEL_SELF,
    panelSelfValues: panelSelfValues,
    selfShownCurrent: selfShownCurrent,
    panelLedOfLight: panelLedOfLight,
    panelReads: panelReads,
    panelsReadSince: panelsReadSince,
    detailsSummary: detailsSummary,
    DEFAULT_PORT: DEFAULT_PORT,
    freePanelName: freePanelName,
    nameTaken: nameTaken,
    savePanel: savePanel,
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
