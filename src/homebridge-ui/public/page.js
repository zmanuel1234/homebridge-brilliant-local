// The settings page: its tabs, the Setup steps, Sensors & tuning, Rules and Details. Loaded by index.html
// after edits.js (the settings edits) and after Homebridge has set up `window.homebridge`.
(async () => {
  const { homebridge, BrilliantEdits: edits, BrilliantRanges: RANGES } = window;
  const rangeText = (r) => r.min + ' to ' + r.max;
  for (const span of document.querySelectorAll('[data-range]')) {
    const from = RANGES[span.dataset.range];
    const to = span.dataset.to ? RANGES[span.dataset.to] : from;
    span.textContent = from.min + ' to ' + to.max;
  }
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...children) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children) if (c) e.append(c);
    return e;
  };
  // A link to another tab, for a message that sends the reader there
  const tabLink = (which, label) => {
    const a = el('a', { href: '#', text: label });
    a.addEventListener('click', (e) => {
      e.preventDefault();
      showTab(which);
      tabButton(which).focus(); // the link's own tab is hidden now: keep the keyboard on the tabs
    });
    return a;
  };
  // A result or problem, as a small alert in the theme's colours
  const message = (box, ok, text, kind) => {
    box.className = 'small alert ' + (kind ? 'alert-' + kind : ok ? 'alert-success' : 'alert-danger');
    box.textContent = text;
    box.style.display = text ? 'block' : 'none';
  };
  const badge = (n, kind, text) => {
    const b = $('bl-badge-' + n);
    b.className = 'badge ' + ({ ok: 'bg-success', todo: 'bg-warning text-dark', off: 'bg-secondary' }[kind]);
    b.textContent = text;
  };
  async function ask(path, body) {
    try {
      // A request that never comes back would freeze its button for good: give up after a minute.
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer after 60 seconds')), 60000); });
      try {
        return await Promise.race([homebridge.request(path, body || {}), late]);
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      return { ok: false, message: 'The settings server didn\'t answer: ' + (e && e.message ? e.message : e) };
    }
  }

  // ---------------------------------------------------------------- the settings being edited

  let config = {};
  let newBlock = false;
  try {
    const blocks = await homebridge.getPluginConfig();
    if (!blocks.length) {
      // A new install has no settings block yet, and the form only shows an existing one
      config = { name: 'Brilliant Local' };
      newBlock = true;
      await homebridge.updatePluginConfig([config]);
    } else {
      config = blocks[0];
    }
  } catch { /* the form shows what the UI has */ }
  // The plugin's settings schema: its defaults, which Homebridge's form fills in, count the same as a value left out.
  let schema = null;
  try {
    const s = await homebridge.getPluginConfigSchema();
    schema = (s && s.schema) || null;
  } catch { /* compared without the defaults */ }
  // The settings as they were when the page opened (Homebridge keeps changes in its form until Save, which closes the page);
  // none on a new install, whose first block is not saved yet.
  const savedKey = newBlock ? null : edits.settingsKey(config, schema);
  // The note is said when the settings now differ from what was saved. `onlyHide`: take it away when they are the same
  // again, never show it (a change made on the Settings tab is Homebridge's form's own).
  function showUnsaved(onlyHide) {
    const differs = savedKey === null || edits.settingsKey(config, schema) !== savedKey;
    if (!differs) $('bl-unsaved').style.display = 'none';
    else if (!onlyHide) $('bl-unsaved').style.display = 'block';
  }
  homebridge.addEventListener('configChanged', (event) => {
    const adapterBefore = (config.mesh && config.mesh.adapter) || 'builtin';
    config = (event.data && event.data[0]) || {};
    // A change undone on the Settings tab takes the note away (a change made there shows none: that is Homebridge's form).
    showUnsaved(true);
    $('bl-adapter').value = (config.mesh && config.mesh.adapter) || 'builtin';
    checkSettings();
    renderPanels();
    renderSwitches();
    if (tab === 'rules') renderRules();
    // Changed on the Settings tab: the command and the check follow it.
    if (((config.mesh && config.mesh.adapter) || 'builtin') !== adapterBefore) refresh();
  });
  // Redraws a box and puts the keyboard back on the same control (by its place in the box), with
  // the caret: a change saved from one field redraws the box just as the next field is clicked or
  // tabbed to, and without this that field would lose the keyboard.
  const focusables = (box) => [...box.querySelectorAll('input, select, textarea, button')];
  function keepFocus(box, draw) {
    const a = document.activeElement;
    const i = a && box.contains(a) ? focusables(box).indexOf(a) : -1;
    const caret = i >= 0 && typeof a.selectionStart === 'number' ? [a.selectionStart, a.selectionEnd] : null;
    draw();
    const n = i >= 0 ? focusables(box)[i] : null;
    if (n) {
      n.focus();
      if (caret) { try { n.setSelectionRange(caret[0], caret[1]); } catch { /* a type with no caret */ } }
    }
  }
  // Homebridge's form rejects a poll time of 1 to 29 seconds; this says why, in words, on every tab.
  function checkSettings() {
    const v = config.mesh ? config.mesh.pollSeconds : undefined;
    const bad = v !== undefined && v !== null && v !== '' && !(Number.isInteger(v) && (v === 0 || (v >= 30 && v <= 86400)));
    message($('bl-problem'), false, bad ? 'Read every light\'s state every: use 0 (never) or 30 to 86400 seconds. Until you change it the plugin ignores it and uses 300.' : '');
  }
  async function save(change) {
    change(config);
    try {
      await homebridge.updatePluginConfig([config]);
    } catch (e) {
      message($('bl-problem'), false, 'Homebridge did not accept this change: ' + (e && e.message ? e.message : e) + '. Reload the page and try again.');
      return;
    }
    // Homebridge keeps these in the form until its Save button is pressed (it has no "unsaved" marker of its own). Said only
    // when the settings now differ from what was saved: a reinstall or a name typed again changes nothing, and an Undo
    // back to the saved settings takes it away.
    showUnsaved(false);
    renderPanels();
    renderSwitches();
  }
  const mesh = () => (config.mesh = config.mesh || {});
  const panelsCfg = () => (config.panels = config.panels || {});
  const devices = () => (panelsCfg().devices = Array.isArray(panelsCfg().devices) ? panelsCfg().devices : []);

  // ---------------------------------------------------------------- status

  checkSettings();

  $('bl-adapter').value = mesh().adapter || 'builtin';

  let status = { helper: null, panels: [], switches: null, keysProblem: '' };
  const live = new Map(); // host -> { agent, rootSsh }
  let refreshes = 0;
  async function refresh(quiet) {
    const mine = ++refreshes;
    const answer = await ask('/status', {
      panels: devices().map((d) => ({ host: d.host, port: d.port })),
      keysFile: mesh().keysFile,
      adapter: mesh().adapter || 'builtin',
    });
    // Only the latest question counts: an older answer (for the adapter chosen before) arriving
    // late must not put its command on the page.
    if (mine !== refreshes) return;
    if (!answer.ok) {
      $('bl-helper-status').textContent = answer.message;
      return;
    }
    // A timed check (quiet) redraws only when a panel's state really changed, so typing isn't disturbed.
    if (quiet === true && answer.panels.every((p) => { const o = live.get(p.host); return o && o.agent === p.agent && o.rootSsh === p.rootSsh; })) return;
    status = answer;
    for (const p of answer.panels) live.set(p.host, p);
    renderHelper();
    renderPanels();
    renderSwitches();
  }

  function renderHelper() {
    const h = status.helper;
    const box = $('bl-helper-status');
    $('bl-adapter').value = mesh().adapter || 'builtin';
    const found = h && Array.isArray(h.adapters) ? h.adapters : [];
    $('bl-adapters').textContent = found.length
      ? 'Found: ' + found.map((a) => a.name + (a.usb ? ' (USB)' : ' (built-in)')).join(', ')
      : 'No Bluetooth adapter found.';
    if (h && h.running && h.socket && h.current && h.adapterOk === false) {
      box.className = 'small mb-1';
      box.textContent = 'The Bluetooth radio service is set up for a different adapter (' + h.adapter + '). Run the command below to switch it.';
      badge(1, 'todo', 'Update');
      $('bl-helper-command').value = status.helperCommand || '';
      $('bl-helper-install').style.display = 'block';
    } else if (h && h.running && h.socket && h.current) {
      box.className = 'small mb-1';
      box.textContent = 'The Bluetooth radio service is running.';
      badge(1, 'ok', 'Ready');
      $('bl-helper-install').style.display = 'none';
    } else if (h && h.running && h.socket) {
      // Running, but an older helper (an update changed it): install the service again.
      box.className = 'small mb-1';
      box.textContent = 'The Bluetooth radio service is running an older helper: this update changed it. Run the command below once more.';
      badge(1, 'todo', 'Update');
      $('bl-helper-command').value = status.helperCommand || '';
      $('bl-helper-install').style.display = 'block';
    } else {
      box.className = 'small mb-1';
      badge(1, 'todo', h && h.running ? 'Starting' : 'Install');
      box.textContent = h && h.running ? 'The Bluetooth radio service is running but not ready yet.' : 'The Bluetooth radio service isn\'t installed (or isn\'t running).';
      $('bl-helper-command').value = status.helperCommand || '';
      $('bl-helper-install').style.display = 'block';
    }
  }

  $('bl-adapter').addEventListener('change', () => {
    const value = $('bl-adapter').value;
    // The command and the check follow the choice straight away; it's kept when you press Save.
    save((c) => edits.setAdapter(c, value)).then(refresh, (e) => message($('bl-helper-result'), false, "Couldn't change the adapter: " + (e && e.message ? e.message : e)));
  });
  $('bl-helper-copy').addEventListener('click', async () => {
    const box = $('bl-helper-command');
    let copied = false;
    try { await navigator.clipboard.writeText(box.value); copied = true; } catch { /* not allowed here: select it instead */ }
    if (!copied) { box.focus(); box.select(); }
    message($('bl-helper-result'), true, copied ? 'Copied.' : 'Selected: press Ctrl+C (Cmd+C on a Mac) to copy.');
  });
  $('bl-helper-check').addEventListener('click', async () => {
    const button = $('bl-helper-check');
    button.disabled = true;
    homebridge.showSpinner();
    // The service takes a few seconds to start: keep checking for up to 8 s before saying it isn't running.
    for (let i = 0; i < 5; i++) {
      await refresh();
      const h = status.helper;
      if ((h && h.running && h.socket && h.current) || i === 4) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    homebridge.hideSpinner();
    button.disabled = false;
    const h = status.helper;
    const ready = !!(h && h.running && h.socket && h.current && h.adapterOk !== false);
    // Say what's wrong, as the status above does: a running service isn't "not running".
    const why = h && h.running && h.socket && h.current && h.adapterOk === false
      ? 'The service is running, but set up for ' + h.adapter + ' and you chose ' + (mesh().adapter || 'builtin') + '. Run the command to switch it.'
      : h && h.running && h.socket && !h.current
        ? 'The service is running an older helper. Run the command again.'
        : h && h.running && !h.socket
          ? 'The service is running but not ready yet. Wait a few seconds and check again.'
          : 'Not running yet. If the command printed an error, it says what to do.';
    message($('bl-helper-result'), ready, ready ? '' : why);
  });

  // ---------------------------------------------------------------- panels

  let found = []; // hosts announced on the network, not yet in the settings
  // What each panel's row holds, kept when the rows are drawn again (after a save, say)
  const rows = new Map(); // host -> { name, password, read, message, ok, busy }
  const row = (host) => {
    if (!rows.has(host)) rows.set(host, { name: '', typed: false, optionsOpen: false, password: '', remember: false, rememberTouched: false, read: true, readTouched: false, agent: true, message: '', ok: true, busy: false, lights: null, lightsAsked: false });
    return rows.get(host);
  };

  let searched = []; // the addresses the last search found, for its message
  const renderPanels = () => keepFocus($('bl-panels'), drawPanels);
  function drawPanels() {
    if (searched.length) {
      const notSet = searched.filter((h) => !devices().some((d) => d && d.host === h)).length;
      message($('bl-find-result'), true, 'Found ' + searched.length + ' panel(s)' + (notSet ? ', ' + notSet + ' not set up yet.' : ', all set up.'));
    }
    const box = $('bl-panels');
    box.replaceChildren();
    const configured = devices();
    const hosts = [...configured.map((d) => d && d.host).filter(Boolean), ...found.filter((f) => !configured.some((d) => d && d.host === f.host)).map((f) => f.host)];
    if (!hosts.length) {
      box.append(el('p', { class: 'small bl-muted mb-0', text: 'No panels yet: press Find panels.' }));
      badge(2, 'off', 'None yet');
      return;
    }
    const ready = configured.filter((d) => d && live.get(d.host) && live.get(d.host).agent).length;
    if (!configured.length && status.switches && status.switches.length) badge(2, 'off', 'Switches only');
    else badge(2, ready && ready === hosts.length ? 'ok' : 'todo', ready + ' of ' + hosts.length + ' set up');
    const offered = []; // default names given to new panels in this list
    for (const host of hosts) box.append(panelRow(host, configured.find((d) => d && d.host === host), offered));
  }

  function panelRow(host, device, offered) {
    const r = row(host);
    const state = live.get(host);
    const other = found.find((f) => f.host === host && f.home > 1);
    // The badges say the rest; this is what to do about Root SSH.
    const todo = state && state.rootSsh ? 'turn it off in the Brilliant app when you\'re done' : '';

    // The name follows the settings (it may be changed on the Settings tab) until typed here.
    if (!r.typed) {
      const announced = found.find((f) => f.host === host);
      r.name = device && device.name ? device.name : (announced && announced.label) || edits.freePanelName(config, offered);
      if (!device) offered.push(r.name);
    }
    // Ticked while there's no switch list yet, unless changed in this row.
    if (!r.readTouched) r.read = !(status.switches && status.switches.length);
    const name = el('input', { type: 'text', class: 'form-control form-control-sm', style: 'width: 16rem; max-width: 100%', value: r.name, 'aria-label': 'Panel name' });
    name.addEventListener('input', () => { r.name = name.value; r.typed = true; });
    // A password kept on this computer is never sent to the page: the box only says that there is one.
    const saved = !!(status && Array.isArray(status.savedPasswords) && status.savedPasswords.includes(String(host).trim().toLowerCase()));
    const pw = el('input', { type: 'password', class: 'form-control form-control-sm', style: 'max-width: 24rem', placeholder: saved ? '•••••••• saved on this computer (type to replace it)' : 'Panel root password', autocomplete: 'new-password', value: r.password });
    pw.addEventListener('input', () => { r.password = pw.value; });
    // Off unless a password is already kept for this panel (then the box shows that, and unticking it forgets it at the next login).
    if (!r.rememberTouched) r.remember = saved;
    const rememberBox = el('input', { type: 'checkbox', class: 'form-check-input', id: 'bl-remember-' + host, checked: r.remember });
    rememberBox.addEventListener('change', () => { r.remember = rememberBox.checked; r.rememberTouched = true; });
    const forget = saved ? el('button', { type: 'button', class: 'btn btn-elegant btn-sm m-0', text: 'Forget the saved password', disabled: r.busy }) : null;
    if (forget) forget.addEventListener('click', async () => {
      r.busy = true;
      const answer = await ask('/forget-password', { host: String(host).trim() });
      r.busy = false;
      await refresh();
      say(answer.ok, answer.message);
    });
    const read = el('input', { type: 'checkbox', class: 'form-check-input', id: 'bl-read-' + host, checked: r.read });
    read.addEventListener('change', () => { r.read = read.checked; r.readTouched = true; renderPanels(); });
    const result = el('div', { class: 'small alert ' + (r.ok ? 'alert-success' : 'alert-danger'), text: r.message, style: r.message ? '' : 'display: none' });
    // Without the agent, the login only reads the switches: nothing is installed on the panel.
    const agentBox = el('input', { type: 'checkbox', class: 'form-check-input', id: 'bl-agent-' + host, checked: r.agent });
    agentBox.addEventListener('change', () => { r.agent = agentBox.checked; renderPanels(); });
    // The button says what it will do with the two ticks under Options.
    const goText = r.read && r.agent ? (device ? 'Read switches and reinstall agent' : 'Read switches and install agent')
      : r.read ? 'Read switches'
        : r.agent ? (device ? 'Reinstall agent' : 'Install agent')
          : 'Tick an option first';
    const go = el('button', { type: 'button', class: 'btn ' + (device ? 'btn-elegant' : 'btn-primary') + ' btn-sm m-0', text: goText, disabled: r.busy || (!r.read && !r.agent) });
    const remove = device ? el('button', { type: 'button', class: 'btn btn-elegant btn-sm m-0', text: 'Remove agent', disabled: r.busy }) : null;
    const say = (ok, text) => { r.ok = ok; r.message = text; renderPanels(); };

    go.addEventListener('click', async () => {
      const panelName = r.name.trim() || host;
      if (!r.agent && !r.read) {
        r.optionsOpen = true; // the message is about the ticks in the fold
        say(false, 'Tick "Read my switches", "Install the agent", or both.');
        return;
      }
      if (r.agent && edits.nameTaken(config, panelName, host)) {
        say(false, 'Another panel is already called "' + panelName + '": choose another name.');
        return;
      }
      r.busy = true;
      say(true, '');
      homebridge.showSpinner();
      const answer = await ask('/setup-panel', {
        host, port: device && device.port ? device.port : undefined, token: device ? device.token : undefined,
        password: r.password, remember: r.remember, readSwitches: r.read, installAgent: r.agent, readName: !device && r.agent,
        acceptHostKey: r.acceptHostKey,
      });
      // With "Remember" ticked the plugin keeps it (a private file); otherwise it stays in this page, hidden, until the page is reloaded.
      if (answer.ok && r.remember) r.password = '';
      // A changed panel identity: the next click (with the password again) accepts it; kept until
      // a login works (a mistyped password doesn't ask again).
      r.acceptHostKey = answer.hostKeyChanged || (answer.ok ? undefined : r.acceptHostKey);
      r.busy = false;
      homebridge.hideSpinner();
      // The switches read before a later step failed are still saved: the keys file exists.
      if (answer.keysFile) await save((c) => edits.useKeysFile(c, answer.keysFile));
      if (answer.switches) status.switches = answer.switches;
      if (answer.ok && r.agent) r.lightsAsked = false; // a new or reinstalled agent: read its lights again
      if (answer.ok && r.agent) {
        // A new panel takes its name from the Brilliant app, unless one was typed here.
        let finalName = panelName;
        if (!device && !r.typed && answer.panelName && !edits.nameTaken(config, answer.panelName, host)) finalName = answer.panelName;
        r.name = finalName;
        await save((c) => edits.savePanel(c, host, finalName, answer.token, answer.port));
        found = found.filter((f) => f.host !== host);
        await refresh();
      } else if (answer.ok) await refresh(); // the password may have been saved
      let text = answer.message;
      if (answer.ok && answer.agent === false && answer.agentLog) text += ' The agent\'s last lines on the panel: ' + answer.agentLog;
      if (!answer.ok && answer.keysFile) text += ' Your switches were read and saved, though: see step 3.';
      say(answer.ok, text);
    });

    if (remove) {
      // Two clicks: the first asks, the second removes (the row is redrawn, and so reset, by almost anything).
      let armed = false;
      remove.addEventListener('click', async () => {
        if (!armed) {
          armed = true;
          remove.textContent = 'Really remove? Click again';
          setTimeout(() => { armed = false; remove.textContent = 'Remove agent'; }, 6000);
          return;
        }
        if (!r.password && !saved) {
          say(false, 'Enter the panel\'s root password first.');
          return;
        }
        r.busy = true;
        say(true, '');
        homebridge.showSpinner();
        const answer = await ask('/remove-agent', { host, password: r.password, remember: r.remember, acceptHostKey: r.acceptHostKey });
        if (answer.ok && r.remember) r.password = '';
        r.acceptHostKey = answer.hostKeyChanged || (answer.ok ? undefined : r.acceptHostKey);
        r.busy = false;
        homebridge.hideSpinner();
        await refresh();
        say(answer.ok, answer.ok ? answer.message + ' Remove the panel on the Settings tab too, if you like.' : answer.message);
      });
    }

    const state1 = device && state && state.agent ? ['bg-success', 'Running'] : device ? ['bg-warning text-dark', state ? 'Not answering' : 'Checking…'] : ['bg-secondary', 'Not set up'];
    // The less used choices sit in a fold; when one differs from its usual setting, the fold's title says so.
    const changed = [];
    if (!r.agent) changed.push('only reading the switches');
    else if (r.read !== !(status.switches && status.switches.length)) changed.push(r.read ? 'reading the switches' : 'not reading the switches');
    if (r.remember !== saved) changed.push(r.remember ? 'will keep the password' : 'will forget the kept password');
    const options = el('details', { class: 'small mt-1' },
      el('summary', { class: 'bl-muted' }, document.createTextNode('Options'), changed.length ? el('span', { class: 'bl-differs ms-2', text: changed.join(' · ') }) : null),
      remove || forget ? el('div', { class: 'd-flex flex-wrap align-items-center gap-2 mt-1' }, remove, forget) : null,
      el('div', { class: 'form-check mt-1' }, rememberBox, el('label', { class: 'form-check-label', for: 'bl-remember-' + host, text: 'Remember the password on this computer (a private file in Homebridge\'s storage; the page never shows it)' })),
      el('div', { class: 'form-check mt-1' }, read, el('label', { class: 'form-check-label', for: 'bl-read-' + host, text: 'Read my switches from this panel (needed once; again after adding or renaming switches in the Brilliant app)' })),
      el('div', { class: 'form-check' }, agentBox, el('label', { class: 'form-check-label', for: 'bl-agent-' + host, text: 'Install the agent, for this panel\'s own lights: a small program on the panel that a panel update can remove and Brilliant may not support (untick to only read the switches: nothing is installed)' })));
    options.open = r.optionsOpen;
    options.addEventListener('toggle', () => { r.optionsOpen = options.open; });
    return el('div', { class: 'bl-row' },
      el('div', { class: 'd-flex flex-wrap align-items-center gap-2 mb-1' },
        el('strong', { text: host }), el('span', { class: 'badge ' + state1[0], text: state1[1] }),
        state && state.rootSsh ? el('span', { class: 'badge bg-warning text-dark', text: 'Root SSH on' }) : null,
        other ? el('span', { class: 'badge bg-secondary', title: 'This panel belongs to another Brilliant home', text: 'Another home' }) : null,
        el('span', { class: 'small bl-muted', text: todo })),
      el('div', { class: 'd-flex flex-wrap align-items-center gap-2' }, name, pw, go),
      options,
      device && state && state.agent ? panelLights(host, device, r) : null,
      result);
  }

  // A set-up panel's own lights, from its agent, each with Hide, and the panel's own motion sensor: what the
  // panel shows in Home, as two short columns (Lights, Motion sensor) under one heading.
  function panelLights(host, device, r) {
    // Asked once; after a failure, again at a later redraw, but not before 15 s (no loop).
    if (!r.lightsAsked && Date.now() >= (r.lightsRetryAt || 0)) {
      r.lightsAsked = true;
      ask('/panel-lights', { host, port: device.port, token: device.token }).then((answer) => {
        r.lights = answer.ok ? (answer.loads || answer.lights.map((name) => ({ id: '', name }))) : [];
        r.lightsProblem = answer.ok ? '' : answer.message;
        if (!answer.ok) {
          r.lightsAsked = false;
          r.lightsRetryAt = Date.now() + 15000;
        }
        renderPanels();
      });
    }
    // One checkbox per line, the box inside its label: no id needed (names can repeat or hold spaces)
    const tick = (checked, text, onChange) => {
      const input = el('input', { type: 'checkbox', class: 'form-check-input', checked });
      input.addEventListener('change', () => onChange(input.checked));
      return el('label', { class: 'form-check form-check-label d-block mb-0' }, input, document.createTextNode(text));
    };
    const lights = el('div', {}, el('div', { class: 'fw-semibold mb-1', text: 'Lights' }));
    if (r.lights === null) lights.append(el('div', { class: 'bl-muted', text: 'Reading this panel\'s lights…' }));
    else if (!r.lights.length) lights.append(el('div', { class: 'bl-muted', text: r.lightsProblem || 'This panel has no lights of its own.' }));
    else {
      const hidden = Array.isArray(device.hide) ? device.hide.map((n) => String(n).trim().toLowerCase()) : [];
      // Hidden by the panel's id for the light (or by name, from older settings): a rename on the panel keeps it hidden
      for (const light of r.lights) {
        const isHidden = hidden.includes(light.name.trim().toLowerCase()) || (!!light.id && hidden.includes(light.id.trim().toLowerCase()));
        lights.append(tick(!isHidden, light.name, (on) => save((c) => {
          // Older hide entries (names) become ids now, with this change, so a rename on the panel keeps the light hidden and
          // same-named lights are told apart. Never on page load: that would show "not saved yet" without any change.
          edits.hideByIds(c, host, r.lights);
          edits.setPanelLightHidden(c, host, light.name, !on, light.id);
        })));
      }
    }
    // The panel's own motion sensor ("<panel> Motion"), shown whatever happens with its lights
    const sensor = el('div', {}, el('div', { class: 'fw-semibold mb-1', text: 'Motion sensor' }),
      tick(device.motion === true, String(device.name || host).trim() + ' Motion', (on) => save((c) => edits.setPanelMotion(c, host, on))));
    return el('div', { class: 'small mt-2' },
      el('div', { class: 'bl-muted mb-1', text: 'Shown in Home (untick to hide; rename them in the Home app):' }),
      el('div', { class: 'd-flex flex-wrap gap-4 ms-3' }, lights, sensor));
  }

  $('bl-find').addEventListener('click', async () => {
    $('bl-find').disabled = true;
    homebridge.showSpinner();
    const answer = await ask('/discover');
    homebridge.hideSpinner();
    $('bl-find').disabled = false;
    if (answer.ok) found = answer.panels;
    searched = answer.ok ? answer.panels.map((p) => p.host) : [];
    // With panels found, renderPanels() below writes the message (and keeps it current).
    if (!searched.length) message($('bl-find-result'), false, answer.message || 'No panels found.');
    renderPanels();
  });

  $('bl-add').addEventListener('click', () => {
    const host = $('bl-add-host').value.trim();
    if (!host) return;
    if (!found.some((f) => f.host === host) && !devices().some((d) => d && d.host === host)) found.push({ host, home: 0 });
    $('bl-add-host').value = '';
    renderPanels();
  });

  // ---------------------------------------------------------------- switches

  const renderSwitches = () => keepFocus($('bl-switches'), drawSwitches);
  function drawSwitches() {
    const box = $('bl-switches');
    box.replaceChildren();
    const list = status.switches;
    if (!list || !list.length) {
      badge(3, 'off', 'None yet');
      box.append(el('p', { class: 'bl-muted mb-0', text: status.keysProblem === 'no keys file yet' || !list
        ? 'Your switches appear here once a panel has been set up with "Read my switches" ticked (step 2). Then press Save at the bottom and restart the plugin\'s child bridge.'
        : 'The keys file lists no switches: set up a panel again with "Read my switches" ticked.' }));
      return;
    }
    const m = mesh();
    const hidden = new Set(Array.isArray(m.hide) ? m.hide : []);
    const renamed = new Map((Array.isArray(m.lights) ? m.lights : []).filter((l) => l && l.address).map((l) => [l.address, l.name]));
    const motion = new Map((Array.isArray(m.motionSensors) ? m.motionSensors : []).filter((s) => s && s.address).map((s) => [s.address, s.name]));
    const visible = list.filter((x) => !hidden.has(x.address)).length;
    badge(3, m.enabled === true && m.keysFile ? 'ok' : 'todo', list.length + ' found' + (visible < list.length ? ', ' + (list.length - visible) + ' hidden' : ''));
    if (m.enabled !== true || !m.keysFile) box.append(el('div', { class: 'alert alert-warning mb-2', text: 'The switches are found but not turned on yet: set up a panel with "Read my switches" ticked, or turn on "Enable the Brilliant switches" on the Settings tab and set the keys file.' }));
    if (m.discover === false) box.append(el('div', { class: 'alert alert-warning mb-2', text: '"Add the switches listed in the keys file" is off on the Settings tab: only the lights listed there by hand are added.' }));
    // The name word: put after the names taken from the Brilliant app (so test accessories are easy to tell apart in Home).
    const wordOn = config.nameSuffixOn !== false;
    const wordBox = el('input', { type: 'text', class: 'form-control form-control-sm', style: 'width: 9rem', maxlength: '20', value: typeof config.nameSuffix === 'string' ? config.nameSuffix : '', placeholder: 'Test', disabled: !wordOn, 'aria-label': 'The word to add to the names' });
    const wordTick = el('input', { type: 'checkbox', class: 'form-check-input', id: 'bl-word-on', checked: wordOn });
    wordTick.addEventListener('change', () => save((c) => { c.nameSuffixOn = wordTick.checked; }));
    wordBox.addEventListener('change', () => save((c) => { const w = wordBox.value.trim().slice(0, 20); c.nameSuffix = w; }));
    box.append(el('div', { class: 'd-flex flex-wrap align-items-center gap-2 mb-1' },
      el('div', { class: 'form-check m-0' }, wordTick, el('label', { class: 'form-check-label', for: 'bl-word-on', text: 'Add a word to the names' })),
      wordBox,
      el('span', { class: 'small bl-muted', text: 'For example Test: "Hallway Light Test", "Hallway Living Motion Test". Untick to go back to the plain names (the word is kept). Changing it renames the accessories in Home, so leave it off normally. Names you type below are kept as typed.' })));
    const resetNote = el('span', { class: 'small bl-muted' });
    const resetBtn = el('button', { type: 'button', class: 'btn btn-secondary btn-sm m-0', text: "Use the plugin's names for everything" });
    resetBtn.addEventListener('click', async () => {
      resetBtn.disabled = true;
      resetNote.textContent = 'Sending…';
      const answer = await ask('/reset-names');
      resetNote.textContent = answer.ok ? 'Sent. Every tile takes the name in the table below within a few seconds (Home may need a reopen to show it). This also replaces names you typed in the Home app.' : (answer.message || 'It could not be sent.');
      setTimeout(() => { resetBtn.disabled = false; }, 4000);
    });
    box.append(el('div', { class: 'd-flex flex-wrap align-items-center gap-2 mb-2' }, resetBtn, resetNote));
    box.append(el('p', { class: 'bl-muted mb-1', text: 'Each switch with a light becomes a dimmable light in Home. Companions (extra switches for a light on another switch) never get a light of their own, but their motion sensor can be shown. These are the starting names; a name you change in the Home app is kept there.' }));

    const table = el('table', { class: 'table table-sm align-middle mb-0' });
    const scroll = el('div', { class: 'table-responsive' }, table);
    table.append(el('thead', {}, el('tr', {}, ...['Address', 'Kind', 'Name in Home', 'Motion sensor', 'Hide'].map((t) => el('th', { text: t })))));
    const body = el('tbody');
    // The name word ("Test") goes onto names taken from the Brilliant app, as the plugin does; a typed name is kept as typed.
    const word = config.nameSuffixOn === false || typeof config.nameSuffix !== 'string' ? '' : config.nameSuffix.trim().slice(0, 20);
    const withWord = (n) => n + (word ? ' ' + word : '');
    for (const s of list) {
      const isLight = s.role === 'light';
      const appName = s.name || 'Brilliant switch ' + s.address;
      const shownLight = withWord(appName);
      const lightName = renamed.get(s.address) || shownLight;
      // A motion sensor is named after its switch ("Hallway Living Switch" gives "Hallway Living Motion"), else after its light.
      const switchBase = typeof s.switchName === 'string' ? s.switchName.replace(/\s+switch$/i, '').trim() : '';
      const sensorDefault = withWord((switchBase || renamed.get(s.address) || appName) + ' Motion');
      const nameBox = isLight
        ? el('input', { type: 'text', class: 'form-control form-control-sm', value: lightName, placeholder: shownLight, title: 'Empty = the name from the Brilliant app (' + shownLight + ')', 'aria-label': 'Name for ' + appName })
        : el('span', { class: 'bl-muted', text: appName });
      if (isLight) nameBox.addEventListener('change', () => save((c) => edits.renameLight(c, s.address, appName, nameBox.value.trim() === shownLight ? '' : nameBox.value)));
      // In Brilliant a switch's motion only reports when it controls a light (read from the panel)
      const silent = s.motion === false;
      const motionOn = (m.motionAll === true && !silent) || motion.has(s.address);
      const motionBox = el('input', { type: 'checkbox', class: 'form-check-input', checked: motionOn, disabled: m.motionAll === true || (silent && !motionOn), 'aria-label': 'Motion sensor for ' + appName });
      motionBox.addEventListener('change', () => save((c) => edits.setMotion(c, s.address, motionBox.checked)));
      // Its name, companions included, once it's shown
      const motionName = motionOn
        ? el('input', { type: 'text', class: 'form-control form-control-sm mt-1', value: motion.get(s.address) || sensorDefault, placeholder: sensorDefault, 'aria-label': 'Motion sensor name for ' + appName })
        : null;
      if (motionName) motionName.addEventListener('change', () => save((c) => edits.renameMotion(c, s.address, motionName.value, sensorDefault)));
      const hideBox = el('input', { type: 'checkbox', class: 'form-check-input', checked: hidden.has(s.address), 'aria-label': 'Hide ' + appName });
      hideBox.addEventListener('change', () => save((c) => edits.setHidden(c, s.address, hideBox.checked)));
      body.append(el('tr', { class: hidden.has(s.address) ? 'bl-muted' : '' },
        el('td', { text: String(s.address) }),
        el('td', { text: isLight ? 'light' : 'companion' }),
        el('td', {}, nameBox, isLight && renamed.has(s.address) ? el('div', { class: 'small bl-muted mt-1', text: 'In the Brilliant app: ' + appName + ' (empty the box to use it)' }) : null),
        el('td', {}, motionBox, motionName, silent ? el('div', { class: 'small bl-muted mt-1', text: 'Not set up in Brilliant: its motion only reports once it controls a light (set that in the Brilliant app, then read the switches again).' }) : null),
        el('td', {}, hideBox)));
    }
    table.append(body);
    box.append(scroll);
    if (m.motionAll === true) box.append(el('p', { class: 'bl-muted mt-1 mb-0', text: '"A motion sensor for every switch" is on (Settings tab), so every switch with motion set up in Brilliant has one.' }));
    if (list.length && list.every((x) => x.motion === undefined)) box.append(el('p', { class: 'bl-muted mt-1 mb-0', text: 'To see which switches report motion, set up a panel again with "Read my switches" ticked.' }));
  }

  // ---------------------------------------------------------------- backup
  const backupResult = (ok, text, lines) => {
    const box = $('bl-backup-result');
    message(box, ok, text);
    if (lines && lines.length) {
      const list = document.createElement('ul');
      list.className = 'mb-0 mt-1';
      for (const line of lines) {
        const li = document.createElement('li');
        li.textContent = line;
        list.appendChild(li);
      }
      box.appendChild(list);
    }
  };
  $('bl-backup').addEventListener('click', async () => {
    const button = $('bl-backup');
    const pass = $('bl-backup-pass').value;
    if (pass !== $('bl-backup-pass2').value) return backupResult(false, 'The two passphrases don\'t match.');
    button.disabled = true;
    const answer = await ask('/backup', { passphrase: pass });
    button.disabled = false;
    if (!answer.ok) return backupResult(false, answer.message);
    const url = URL.createObjectURL(new Blob([answer.file], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = answer.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    $('bl-backup-pass').value = '';
    $('bl-backup-pass2').value = '';
    backupResult(true, 'Saved ' + answer.name + ' to your downloads. It opens with the passphrase you just typed. Keep both safe, away from this Pi.', answer.lines);
  });
  $('bl-backup-check').addEventListener('click', async () => {
    const file = $('bl-backup-file').files[0];
    if (!file) return backupResult(false, 'Choose a backup file first.');
    const button = $('bl-backup-check');
    button.disabled = true;
    const answer = await ask('/backup-check', { file: await file.text(), passphrase: $('bl-backup-checkpass').value });
    button.disabled = false;
    $('bl-backup-checkpass').value = '';
    backupResult(answer.ok, answer.message, answer.lines);
  });

  $('bl-report').addEventListener('click', async () => {
    const button = $('bl-report');
    button.disabled = true;
    homebridge.showSpinner();
    const answer = await ask('/report', { config });
    homebridge.hideSpinner();
    button.disabled = false;
    const note = $('bl-report-note');
    if (!answer.ok) {
      message(note, false, answer.message);
      $('bl-report-box').style.display = 'block';
      return;
    }
    const text = $('bl-report-text');
    text.value = answer.report;
    $('bl-report-box').style.display = 'block';
    let copied = false;
    try { await navigator.clipboard.writeText(answer.report); copied = true; } catch { /* not allowed here: select it instead */ }
    if (!copied) { text.focus(); text.select(); }
    note.className = 'small mb-1';
    note.textContent = answer.message + (copied ? ' Copied.' : ' Selected: press Ctrl+C (Cmd+C on a Mac) to copy.');
  });


  // ---------------------------------------------------------------- sensors (the motion thresholds)

  // The plugin reads and changes them (the mesh is its own); this page asks it through a file and
  // looks for its answer: { updated, sensors: [{ address, name, companion, low, high, read, error, previous }], result }.
  let limits = null;
  const limitEdits = new Map(); // address -> { low, high } as typed
  let limitsBusy = false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // When one Apply has two changes to make, they go one after the other with a pause between (not as one command).
  const PAUSE_BETWEEN_WRITES_MS = 2500;
  const limitsSay = (ok, text, kind) => message($('bl-limits-result'), ok, text, kind);
  // The long waits for the plugin show a line with the seconds so far and a Cancel button, not Homebridge's blocking spinner.
  let cancelWait = false;
  const waitText = (since) => 'Waiting for the plugin… ' + Math.round((Date.now() - since) / 1000) + ' s';
  const PLUGIN_SILENT = "The plugin didn't answer. It has to be running with the mesh switches turned on (Setup tab), and the Bluetooth radio service up.";
  const CANCELLED = "Stopped waiting. The plugin may still finish it: press the read button again to see.";
  for (const b of document.querySelectorAll('.bl-cancel')) b.addEventListener('click', () => { cancelWait = true; });
  const showCancel = () => { for (const b of document.querySelectorAll('.bl-cancel')) b.style.display = limitsBusy || tuningBusy || detailsBusy ? '' : 'none'; };
  const whole = (v) => (v === '' || v === null || v === undefined ? NaN : Number(v));
  const limitsOk = (low, high) => Number.isInteger(low) && Number.isInteger(high) && low >= RANGES.motionThreshold.min && high <= RANGES.motionThreshold.max && low < high;

  async function loadLimits() {
    const answer = await ask('/limits');
    if (answer.ok) limits = answer.state;
    renderLimits();
  }

  // Sends a request and waits for the plugin's answer (it looks every couple of seconds).
  // The answer to a change stays next to the switch it was for (the message at the top of the tab is out of
  // sight when the table is long): kept per switch, drawn with its row, cleared when the next change starts.
  const rowSays = new Map(); // address -> [{ ok, text }]
  const rowClear = (address) => {
    if (rowSays.delete(address)) renderLimits();
  };
  const rowSay = (address, ok, text) => {
    if (address === undefined || !text) return;
    rowSays.set(address, [...(rowSays.get(address) || []), { ok, text }]);
    renderLimits();
  };

  async function limitsRequest(body) {
    if (limitsBusy) return;
    limitsBusy = true;
    cancelWait = false;
    limitsSay(true, '', 'info');
    renderLimits();
    try {
      const sent = await ask('/limits-request', body);
      if (!sent.ok) {
        rowSay(body.address, false, sent.message);
        return limitsSay(false, sent.message);
      }
      const since = Date.now();
      const end = since + 90000;
      while (Date.now() < end) {
        limitsSay(true, waitText(since), 'info');
        await sleep(1000);
        if (cancelWait) {
          rowSay(body.address, false, CANCELLED);
          return limitsSay(false, CANCELLED);
        }
        const answer = await ask('/limits');
        if (!answer.ok || !answer.state) continue;
        limits = answer.state;
        const r = limits.result;
        if (r && r.id === sent.id) {
          if (r.ok && body.address !== undefined) limitEdits.delete(body.address);
          rowSay(body.address, r.ok, r.message);
          limitsSay(r.ok, r.message);
          return r.ok;
        }
      }
      rowSay(body.address, false, PLUGIN_SILENT);
      limitsSay(false, PLUGIN_SILENT);
    } finally {
      limitsBusy = false;
      renderLimits();
    }
  }

  // The app shows the status light as 0-100; the switch keeps 0-1000 (ten times as much).
  const appLevel = (raw) => (raw === null || raw === undefined ? null : Math.round(raw) / 10);

  // One table for the motion thresholds and the status light, with one Apply per switch; under each switch, what the panels hold.
  const renderLimits = () => keepFocus($('bl-limits'), drawLimits);
  function drawLimits() {
    const box = $('bl-limits');
    box.textContent = '';
    const busy = limitsBusy || tuningBusy || detailsBusy;
    showCancel();
    $('bl-limits-read').disabled = busy;
    $('bl-limits-when').textContent = limits && limits.updated ? 'Updated ' + new Date(limits.updated).toLocaleString() : '';
    const sensors = limits && Array.isArray(limits.sensors) ? limits.sensors : [];
    if (!sensors.length) {
      box.append(el('p', { class: 'small' }, 'No readings yet. Press "Read from the switches and panels". The plugin has to be running with the mesh switches turned on and the Bluetooth radio service up: finish the ', tabLink('setup', 'Setup tab'), ' first (the radio, one panel read), press Save and restart the plugin\'s child bridge. It reads the thresholds a short while after it starts, then about once an hour.'));
      return;
    }
    const tuningOf = (address) => (tuning && Array.isArray(tuning.switches) ? tuning.switches.find((t) => t.address === address) : null);
    const detailOf = (address) => (details && Array.isArray(details.switches) ? details.switches.find((d) => d.address === address) : null);
    const panels = details && Array.isArray(details.panels) ? details.panels : [];
    const tbody = el('tbody');
    for (const s of sensors) {
      // ---- the motion thresholds (written together)
      const typed = limitEdits.get(s.address) || { low: s.low, high: s.high };
      const field = (value, label) => el('input', { type: 'number', min: RANGES.motionThreshold.min, max: RANGES.motionThreshold.max, step: 1, class: 'form-control form-control-sm', style: 'width: 5.5rem', value: value === null || value === undefined ? '' : String(value), 'aria-label': label + ' of ' + s.name, disabled: busy });
      const low = field(typed.low, 'No motion below');
      const high = field(typed.high, 'Motion above');
      const apply = el('button', { type: 'button', class: 'btn btn-primary btn-sm m-0', text: 'Apply' });
      const hint = el('div', { class: 'small text-danger' });

      // ---- the status light (the app's 0-100 scale)
      const t = tuningOf(s.address);
      const rawNow = t && t.values ? t.values.led : null;
      const now = appLevel(rawNow);
      const ledId = s.address + ':led';
      const ledTyped = tuningEdits.has(ledId) ? tuningEdits.get(ledId) : now;
      const led = el('input', { type: 'number', min: RANGES.statusLightApp.min, max: RANGES.statusLightApp.max, step: 1, class: 'form-control form-control-sm', style: 'width: 5.5rem', value: ledTyped === null || ledTyped === undefined ? '' : String(ledTyped), placeholder: 'not read', 'aria-label': 'Status light brightness of ' + s.name, disabled: busy });

      // One Apply per switch: it applies whichever of the two (the thresholds, the status light) was changed.
      const state = () => {
        const l = whole(low.value);
        const h = whole(high.value);
        const v = led.value === '' ? NaN : Number(led.value);
        const limitsChanged = l !== s.low || h !== s.high;
        const ledChanged = led.value !== '' && Math.round(v * 10) !== rawNow;
        const limitsFine = !limitsChanged || limitsOk(l, h);
        const ledFine = led.value === '' || (Number.isInteger(v) && v >= RANGES.statusLightApp.min && v <= RANGES.statusLightApp.max);
        return { l, h, v, limitsChanged, ledChanged, limitsFine, ledFine, ok: (limitsChanged || ledChanged) && limitsFine && ledFine };
      };
      const sync = () => {
        const st = state();
        if (st.limitsChanged) limitEdits.set(s.address, { low: low.value === '' ? null : st.l, high: high.value === '' ? null : st.h });
        else limitEdits.delete(s.address);
        if (st.ledChanged) tuningEdits.set(ledId, st.v); else tuningEdits.delete(ledId);
        apply.disabled = busy || !st.ok;
        hint.textContent = !st.limitsFine ? 'No motion below must be a whole number below Motion above (' + rangeText(RANGES.motionThreshold) + ').' : !st.ledFine ? 'The status light is a whole number from ' + rangeText(RANGES.statusLightApp) + '.' : '';
      };
      low.addEventListener('input', sync);
      high.addEventListener('input', sync);
      led.addEventListener('input', sync);
      apply.addEventListener('click', async () => {
        const st = state();
        rowClear(s.address);
        let any = false;
        if (st.limitsChanged && (await limitsRequest({ action: 'set', address: s.address, low: st.l, high: st.h }))) any = true;
        if (st.limitsChanged && st.ledChanged) await sleep(PAUSE_BETWEEN_WRITES_MS);
        if (st.ledChanged && (await tuningRequest({ action: 'set', address: s.address, key: 'led', value: st.v * 10 }))) any = true;
        if (any) await refreshPanelsAfterChange();
      });
      sync();

      const switchName = (detailOf(s.address) || {}).brilliant;
      const name = el('td', {}, el('div', { text: s.name }), switchName ? el('div', { class: 'small bl-muted', text: 'switch: ' + switchName }) : null, hint);
      if (s.companion) name.append(el('div', { class: 'small bl-muted', text: 'companion switch' }));
      for (const said of rowSays.get(s.address) || []) name.append(el('div', { class: 'small alert alert-' + (said.ok ? 'success' : 'danger'), role: 'status', text: said.text }));
      // A miss can be on the thresholds (s) or on the status light (t): either one is shown on the row.
      const missed = s.error ? s : t && t.error ? t : null;
      if (missed) name.append(el('div', { class: 'small text-danger', text: "Didn't answer the last time it was asked" + (s.error ? '' : ' (status light)') + (missed.read ? ' (last read ' + new Date(missed.read).toLocaleString() + ')' : '') + '.' }));
      tbody.append(el('tr', { class: 'border-bottom-0' }, name,
        el('td', {}, low), el('td', {}, high),
        el('td', {}, led),
        el('td', {}, apply)));

      // ---- what the panels hold for this switch
      const brilliant = switchName;
      const known = panels.map((p) => ({ name: p.name, copy: panelCopyOf(p, brilliant) })).filter((c) => c.copy);
      const line = el('td', { colspan: '5', class: 'small pt-0' });
      const differing = [];
      if (panelsSettling > 0 && panels.length) {
        line.append(el('span', { class: 'bl-muted', text: 'Panels: updating…' }));
      } else if (!panels.some((p) => p.details && Array.isArray(p.details.meshAll))) {
        line.append(el('span', { class: 'bl-muted', text: 'Panels: not read yet.' }));
      } else if (!known.length) {
        line.append(el('span', { class: 'bl-muted', text: brilliant ? 'Panels: this switch was not found on them under the name the plugin knows (renamed in the Brilliant app? read the panels again on the Setup tab).' : 'Panels: no name from the keys file, so its copy can\'t be found.' }));
      } else {
        line.append(el('span', { class: 'bl-muted', text: 'Panels: ' }));
        const parts = [['motionLow', 'no motion below', s.low], ['motionHigh', 'motion above', s.high], ['led', 'status light', rawNow]];
        parts.forEach(([key, label, mine], i) => {
          const theirs = known.map((c) => c.copy[key]);
          const same = theirs.every((v) => v === theirs[0]);
          const shown = key === 'led' ? (v) => show(appLevel(v)) : show;
          const text = same ? shown(theirs[0]) : known.map((c) => c.name + ' ' + shown(c.copy[key])).join(', ');
          const differs = mine !== null && mine !== undefined && (!same || theirs[0] !== mine);
          if (differs) differing.push([key, mine]);
          line.append(el('span', { class: differs ? 'bl-differs' : 'bl-muted', text: (i ? ' · ' : '') + label + ' ' + text }));
        });
        if (differing.length) {
          const fix = el('button', { type: 'button', class: 'btn btn-primary btn-sm m-0 ms-2', text: "Copy the switch's values", disabled: busy });
          fix.addEventListener('click', async () => {
            rowClear(s.address);
            let any = false;
            for (const [key, value] of differing) if (await tuningRequest({ action: 'panel-set', address: s.address, key, value })) any = true;
            if (any) await refreshPanelsAfterChange();
          });
          line.append(fix);
        }
      }
      tbody.append(el('tr', {}, line));
    }
    // The panels' own motion sensors share this table: the same two thresholds, written to the panel itself.
    for (const p of panels) {
      if (!p.details) continue;
      const now = panelSelfNow(p.name, p.details, p.read);
      if (now.motionLow === null || now.motionHigh === null) continue;
      const lowId = p.name + ':motionLow';
      const highId = p.name + ':motionHigh';
      const pfield = (id, value, label) => el('input', { type: 'number', min: RANGES.motionThreshold.min, max: RANGES.motionThreshold.max, step: 1, class: 'form-control form-control-sm', style: 'width: 5.5rem', 'aria-label': p.name + ': ' + label, value: selfEdits.has(id) ? selfEdits.get(id) : String(value) });
      const plow = pfield(lowId, now.motionLow, 'No motion below');
      const phigh = pfield(highId, now.motionHigh, 'Motion above');
      const papply = el('button', { type: 'button', class: 'btn btn-primary btn-sm m-0', text: 'Apply' });
      const phint = el('div', { class: 'small text-danger' });
      const pstate = () => {
        const l = whole(plow.value);
        const h = whole(phigh.value);
        const changed = l !== now.motionLow || h !== now.motionHigh;
        return { l, h, changed, ok: changed && limitsOk(l, h) };
      };
      const psync = () => {
        const st = pstate();
        if (plow.value !== String(now.motionLow)) selfEdits.set(lowId, plow.value); else selfEdits.delete(lowId);
        if (phigh.value !== String(now.motionHigh)) selfEdits.set(highId, phigh.value); else selfEdits.delete(highId);
        papply.disabled = busy || selfBusy || !st.ok;
        phint.textContent = st.changed && !st.ok ? 'No motion below must be a whole number below Motion above (' + rangeText(RANGES.motionThreshold) + ').' : '';
      };
      plow.addEventListener('input', psync);
      phigh.addEventListener('input', psync);
      papply.addEventListener('click', async () => {
        const st = pstate();
        selfClearSays(p.name);
        // One at a time, in the order that keeps "no motion below" under "motion above" at every step.
        const order = st.h >= now.motionHigh ? [['motionHigh', st.h, now.motionHigh], ['motionLow', st.l, now.motionLow]] : [['motionLow', st.l, now.motionLow], ['motionHigh', st.h, now.motionHigh]];
        let first = true;
        for (const [key, value, was] of order) {
          if (value === was) continue;
          if (!first) await sleep(PAUSE_BETWEEN_WRITES_MS);
          first = false;
          await selfChange(p.name, key, value);
        }
        renderLimits();
      });
      psync();
      const pname = el('td', {}, el('div', { text: p.name }), el('div', { class: 'small bl-muted', text: "the panel's own motion sensor" }), phint);
      for (const k of ['motionLow', 'motionHigh']) {
        const said = selfSays.get(p.name + ':' + k);
        if (said) pname.append(el('div', { class: 'small alert alert-' + (said.ok ? 'success' : 'danger'), role: 'status', text: said.text }));
      }
      tbody.append(el('tr', {}, pname, el('td', {}, plow), el('td', {}, phigh), el('td', { class: 'bl-muted', text: '–' }), el('td', {}, papply)));
    }
    box.append(el('div', { class: 'table-responsive' }, el('table', { class: 'table table-sm align-middle' },
      el('thead', {}, el('tr', {}, el('th', { text: 'Switch' }), el('th', { text: 'No motion below' }), el('th', { text: 'Motion above' }),
        el('th', { text: 'Status light brightness' }), el('th', {}))), tbody)));
  }
  // One button reads the switches' thresholds, their status lights and the panels' copies.
  $('bl-limits-read').addEventListener('click', async () => {
    await limitsRequest({ action: 'read' });
    if (cancelWait) return; // Cancel stops the whole read, not just the step it was clicked in
    await tuningRequest({ action: 'read' });
    if (cancelWait) return;
    await detailsRequest();
    renderLimits();
  });


  // ---------------------------------------------------------------- details (read-only)

  // { updated, panels: [{ name, read, error, details: { sensor, temps } }], switches: [{ address, name, companion, values, read, error }], result }
  let details = null;
  let detailsBusy = false;
  const detailsOpen = new Map(); // panel name -> its section is open
  const ruleOptionsOpen = new Set(); // rules (by place) whose "More options" is open: a save redraws the card, and it should stay open
  const innerOpen = new Map(); // 'panel name:own' / ':switches' -> that inner section is open (kept apart so no panel name can collide)
  const detailsSay = (ok, text, kind) => message($('bl-details-result'), ok, text, kind);
  const SWITCH_COLUMNS = [
    ['motionLow', 'No motion below'], ['motionHigh', 'Motion above'], ['motionScore', 'Level now'], ['motionDetected', 'Motion now'],
    ['temperature', 'Internal temperature (raw)'], ['led', 'Status light'],
  ];
  const show = (v) => (v === null || v === undefined ? '–' : v === true ? 'yes' : v === false ? 'no' : String(v));
  const degrees = (v) => (v === null || v === undefined ? '–' : v.toFixed(1) + ' °C');

  // After a change that is copied to the panels, the plugin re-reads the panels itself (a few seconds later): wait, up to
  // ~30 s, until every panel has a newer read than before the change (compared by the plugin's own timestamps).
  async function loadDetailsAfterChange() {
    const before = edits.panelReads(details);
    for (let i = 0; i < 20; i++) {
      await sleep(1500);
      await loadDetails();
      if (edits.panelsReadSince(before, details)) return;
    }
  }

  // The panel's own settings (motion thresholds, screen brightness, volumes): typed values kept across redraws, one change at a time.
  const selfEdits = new Map(); // panel:key -> typed
  const selfSays = new Map(); // panel:key -> { ok, text }
  const levelPaused = new Map(); // panel -> true when its motion level reporting was turned off on this page (the plugin then stops keeping it on)
  const selfShown = new Map(); // panel:key -> { value, read }: what a change that took made it, shown until the panel is read again
  let selfBusy = false;
  // What "Mute off" will put back, per panel: kept by the plugin (so it works from any browser), read with each answer.
  let selfSaved = {};
  // An older message about this panel (an earlier Apply, a Mute) goes when something new is done, so they don't pile up.
  function selfClearSays(panel) {
    for (const k of [...selfSays.keys()]) if (k.indexOf(panel + ':') === 0) selfSays.delete(k);
  }
  async function selfChange(panel, key, value, was, load) {
    if (selfBusy) return;
    selfBusy = true;
    const id = panel + ':' + (load ? load + ':' : '') + key;
    if (load) { for (const k of [...selfSays.keys()]) if (k.indexOf(panel + ':' + load + ':') === 0) selfSays.delete(k); } else selfClearSays(panel);
    selfSays.set(id, { ok: true, text: 'Changing…' });
    renderDetails();
    renderLimits();
    renderDimLevels();
    try {
      const sent = await ask('/panel-self-request', load ? { panel, action: 'load', load, key, value } : key.indexOf('mute') === 0 ? { panel, action: 'mute', on: value, which: key === 'muteMedia' ? 'media' : key === 'muteAlert' ? 'alert' : 'all', was: was || {} } : { panel, key, value });
      if (!sent.ok) {
        selfSays.set(id, { ok: false, text: sent.message });
        return;
      }
      const end = Date.now() + (key.indexOf('mute') === 0 ? 110000 : 60000);
      let done = false;
      while (Date.now() < end && !done) {
        await sleep(1000);
        const answer = await ask('/panel-self');
        const r = answer.ok && answer.state ? answer.state.result : null;
        if (r && r.id === sent.id) {
          selfSays.set(id, { ok: r.ok, text: r.message });
          selfSaved = (answer.state && answer.state.saved) || {};
          const entry = ((details && details.panels) || []).find((x) => x && x.name === panel);
          const read = entry ? entry.read || null : null;
          // A reading that was already under way while the panel changed can finish after the answer and show a half-done state: only one finished well after the change counts.
          const until = r.at && Number.isFinite(Date.parse(r.at)) ? Date.parse(r.at) + 5000 : 0;
          if (r.ok && key.indexOf('mute') !== 0) {
            selfEdits.delete(id);
            if (typeof r.value === 'number') selfShown.set(id, { value: r.value, read, until });
          }
          for (const k of ['mediaVolume', 'alertVolume']) {
            if (r.volumes && typeof r.volumes[k] === 'number') {
              selfEdits.delete(panel + ':' + k);
              selfShown.set(panel + ':' + k, { value: r.volumes[k], read, until });
            }
          }
          done = true;
        }
      }
      if (!done) selfSays.set(id, { ok: false, text: PLUGIN_SILENT });
    } finally {
      selfBusy = false;
      renderDetails();
      renderLimits();
      renderDimLevels();
    }
    if (selfSays.get(id) && selfSays.get(id).ok) await loadDetailsAfterChange();
  }

  // Is the plugin copying changes to the panels? Only then is a re-read coming (Settings tab: Keep the panels in step with the switches).
  const copiesToPanels = () => !!(config.panels && config.panels.enabled && config.panels.updateMeshLights);

  async function loadDetails() {
    const answer = await ask('/details');
    if (answer.ok) details = answer.state;
    const own = await ask('/panel-self');
    if (own.ok && own.state) selfSaved = own.state.saved || {};
    // Not while someone is typing in one of the tables: a redraw would take their cursor away.
    const a = document.activeElement;
    // Not while a change to the panel is under way either: what a reading shows halfway would only flicker.
    if (!selfBusy && !(a && a.tagName === 'INPUT' && $('bl-details-box').contains(a))) renderDetails();
    if (!(a && a.tagName === 'INPUT' && ($('bl-limits').contains(a) || $('bl-panelcopy-box').contains(a)))) renderSensors();
  }

  async function detailsRequest() {
    if (detailsBusy) return;
    detailsBusy = true;
    cancelWait = false;
    detailsSay(true, '');
    renderDetails();
    renderLimits();
    try {
      const sent = await ask('/details-request');
      if (!sent.ok) return detailsSay(false, sent.message);
      const since = Date.now();
      const end = since + 180000;
      while (Date.now() < end) {
        detailsSay(true, waitText(since), 'info');
        await sleep(1500);
        if (cancelWait) return detailsSay(false, CANCELLED);
        const answer = await ask('/details');
        if (!answer.ok || !answer.state) continue;
        details = answer.state;
        renderDetails();
        const r = details.result;
        if (r && r.id === sent.id) return detailsSay(r.ok, r.message);
      }
      detailsSay(false, "The plugin didn't answer. It has to be running, with the mesh switches or a panel turned on (Setup tab).");
    } finally {
      detailsBusy = false;
      renderDetails();
      renderLimits();
    }
  }

  // The panel's own settings that can be changed: its motion thresholds, screen brightness, volumes. One row each,
  // with what the panel shows now; the plugin checks the range, reads back, and puts the old value back if it did not take.
  // What the panel shows now for its own settings; a change that took shows at once, and once the panel has been read again, what it says is shown.
  function panelSelfNow(name, d, read) {
    const now = edits.panelSelfValues(d);
    for (const r of edits.PANEL_SELF) {
      const kept = selfShown.get(name + ':' + r.key);
      if (!kept) continue;
      if (edits.selfShownCurrent(kept, read)) now[r.key] = kept.value;
      else selfShown.delete(name + ':' + r.key);
    }
    return now;
  }
  function drawPanelSelf(name, d, read) {
    const now = panelSelfNow(name, d, read);
    // The panel's motion thresholds are in the switches' table on the same tab; the rest are here.
    const shown = edits.PANEL_SELF.filter((r) => now[r.key] !== null && r.key !== 'motionLow' && r.key !== 'motionHigh');
    if (!shown.length) return el('p', { class: 'small bl-muted', text: "This panel's own settings weren't shown (install its agent again on the Setup tab to see and change them)." });
    const box = el('div', { class: 'mb-2' });
    const body = el('tbody');
    let muteRow = null;
    if (now.mediaVolume !== null && now.alertVolume !== null) {
      const saved = Object.prototype.hasOwnProperty.call(selfSaved, name) ? selfSaved[name] : null;
      const muted = now.mediaVolume === 0 && now.alertVolume === 0;
      // Also when only one of the two is still 0 after an unfinished mute: Mute off then puts back what was remembered.
      const partly = !!saved && ((saved.mediaVolume !== null && now.mediaVolume === 0) || (saved.alertVolume !== null && now.alertVolume === 0));
      const off = muted || partly;
      // Only what will really be put back (a volume that was not muted has nothing remembered).
      const parts = saved ? [saved.mediaVolume !== null ? 'media ' + saved.mediaVolume : '', saved.alertVolume !== null ? 'alert ' + saved.alertVolume : ''].filter(Boolean) : [];
      const back = parts.length ? ' (puts back ' + parts.join(', ') + ')' : '';
      const was = { mediaVolume: now.mediaVolume, alertVolume: now.alertVolume };
      const buttons = [];
      // With only one volume muted both are offered: mute the rest, or put the muted one back.
      if (!off || (partly && !muted)) {
        const on = el('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', text: 'Mute both' });
        on.disabled = selfBusy;
        on.addEventListener('click', () => void selfChange(name, 'mute', true, was));
        buttons.push(on);
      }
      if (off) {
        const offBtn = el('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', text: 'Unmute both' + back });
        offBtn.disabled = selfBusy || !saved;
        offBtn.addEventListener('click', () => void selfChange(name, 'mute', false, was));
        buttons.push(offBtn);
      }
      const say = selfSays.get(name + ':mute');
      // One more row of the table (after the two volumes): the state of both volumes and the button for them.
      muteRow = el('tr', {}, el('td', { text: 'Mute both volumes' }), el('td', { text: off ? 'muted' : 'on' }),
        el('td', {}, el('div', { class: 'd-flex flex-wrap align-items-center gap-1' }, ...buttons),
          off && !saved ? el('div', { class: 'small bl-muted', text: 'No earlier volumes are saved: set them by hand above.' }) : null,
          say ? el('div', { class: 'small ' + (say.ok ? 'bl-muted' : 'text-danger'), text: say.text }) : null));
    }
    for (const r of shown) {
      const id = name + ':' + r.key;
      if (r.toggle) {
        // On or off: one button that changes it, and what it does.
        const on = now[r.key] === 1;
        const btn = el('button', { type: 'button', class: 'btn btn-sm btn-outline-primary', text: on ? 'Turn off' : 'Turn on' });
        btn.disabled = selfBusy;
        btn.addEventListener('click', () => {
          selfClearSays(name);
          // Turning it off here pauses the plugin's keep-alive for this panel (until it's turned on here again, or a restart).
          if (r.key === 'motionScore') levelPaused.set(name, on);
          void selfChange(name, r.key, on ? 0 : 1);
        });
        const say = selfSays.get(id);
        const state = r.key === 'motionScore' ? edits.motionLevelStateText(on, config, levelPaused.get(name) === true) : on ? 'on' : 'off';
        body.append(el('tr', {}, el('td', { text: r.label }), el('td', { text: state }),
          el('td', {}, btn,
            el('div', { class: 'small bl-muted', text: 'Off is Brilliant\'s default. On: the panel also reports its motion level (the scale of its "no motion below" and "motion above"), shown live as Motion level on the Details tab. The panel turns it off again by itself after 5 minutes. While "Log the motion sensors\' levels" is on (Settings, Advanced), the plugin keeps it on so the log has the panel\'s levels all day; turning it off here pauses that for this panel.' }),
            say ? el('div', { class: 'small ' + (say.ok ? 'bl-muted' : 'text-danger'), text: say.text }) : null)));
        continue;
      }
      const input = el('input', { type: 'number', class: 'form-control form-control-sm', style: 'width: 6rem', min: String(r.min), max: String(r.max), step: '1' });
      input.value = selfEdits.has(id) ? selfEdits.get(id) : String(now[r.key]);
      input.disabled = selfBusy;
      input.addEventListener('input', () => selfEdits.set(id, input.value));
      const apply = el('button', { type: 'button', class: 'btn btn-sm btn-outline-primary', text: 'Apply' });
      apply.disabled = selfBusy;
      apply.addEventListener('click', () => {
        const v = Number(input.value);
        selfClearSays(name);
        if (input.value.trim() === '' || !Number.isInteger(v) || v < r.min || v > r.max) {
          selfSays.set(id, { ok: false, text: 'Enter a whole number from ' + r.min + ' to ' + r.max + '.' });
          return renderDetails();
        }
        if (v === now[r.key]) {
          selfSays.set(id, { ok: true, text: 'Already ' + v + '.' });
          return renderDetails();
        }
        void selfChange(name, r.key, v);
      });
      const say = selfSays.get(id);
      // The two volumes each get their own Mute / Unmute (what Unmute puts back is remembered by the plugin).
      let rowMute = null;
      let rowSay = null;
      if (r.key === 'mediaVolume' || r.key === 'alertVolume') {
        const muteKey = r.key === 'mediaVolume' ? 'muteMedia' : 'muteAlert';
        const kept = Object.prototype.hasOwnProperty.call(selfSaved, name) ? selfSaved[name][r.key] : null;
        const isOff = now[r.key] === 0;
        rowMute = el('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary ms-1', text: isOff ? 'Unmute' + (kept !== null && kept !== undefined ? ' (' + kept + ')' : '') : 'Mute' });
        rowMute.disabled = selfBusy || (isOff && (kept === null || kept === undefined));
        if (isOff && (kept === null || kept === undefined)) rowMute.title = 'Nothing is remembered for this volume: type the volume and press Apply.';
        rowMute.addEventListener('click', () => void selfChange(name, muteKey, !isOff, { mediaVolume: now.mediaVolume, alertVolume: now.alertVolume }));
        rowSay = selfSays.get(name + ':' + muteKey);
      }
      body.append(el('tr', {}, el('td', { text: r.label }), el('td', { text: String(now[r.key]) }),
        el('td', {}, el('div', { class: 'd-flex flex-wrap align-items-center gap-1' }, input, apply, rowMute),
          say ? el('div', { class: 'small ' + (say.ok ? 'bl-muted' : 'text-danger'), text: say.text }) : null,
          rowSay ? el('div', { class: 'small ' + (rowSay.ok ? 'bl-muted' : 'text-danger'), text: rowSay.text }) : null)));
    }
    if (muteRow) body.append(muteRow);
    box.append(el('div', { class: 'table-responsive' }, el('table', { class: 'table table-sm align-middle' },
      el('thead', {}, el('tr', {}, el('th', { text: 'Setting' }), el('th', { text: 'Now' }), el('th', { text: 'New value' }))), body)));
    return box;
  }

  // A folded section that was opened stays open when the tab redraws (it does every few seconds while open).
  function keepOpen(section, key) {
    section.open = innerOpen.get(key) === true;
    section.addEventListener('toggle', () => innerOpen.set(key, section.open));
  }
  // The panels' own settings (the only things on these pages that change a panel) live on the Sensors & tuning tab; Details only reads.
  function renderPanelSelf() {
    const box = $('bl-panelself-box');
    box.textContent = '';
    const panels = details && Array.isArray(details.panels) ? details.panels : [];
    const withDetails = panels.filter((p) => p.details);
    if (!withDetails.length) {
      box.append(el('p', { class: 'small' }, 'Nothing from the panels yet. It needs a panel set up with its agent on the ', tabLink('setup', 'Setup tab'), ' (installed again there if it was installed with an older version).'));
      return;
    }
    for (const p of withDetails) {
      const section = el('details', { class: 'mt-2' });
      section.append(el('summary', { class: 'fw-semibold', text: 'Panel: ' + p.name }));
      const key = 'self:' + p.name;
      section.open = innerOpen.has(key) ? innerOpen.get(key) === true : withDetails.length === 1;
      section.addEventListener('toggle', () => innerOpen.set(key, section.open));
      section.append(drawPanelSelf(p.name, p.details, p.read));
      box.append(section);
    }
  }

  // The plugin release the panel's agent came with, and whether it is behind this plugin's (an agent older than the version stamp reports none).
  function agentBadge(p) {
    if (!p.details) return document.createTextNode('');
    const mine = details && details.pluginVersion;
    const theirs = p.details.agent;
    if (!theirs) return el('span', { class: 'small text-danger fw-normal ms-2', text: 'agent: version not reported (older: install it again on the Setup tab)' });
    const behind = mine && theirs !== mine;
    return el('span', { class: 'small fw-normal ms-2 bl-muted', text: 'agent ' + theirs + (behind ? ' (plugin ' + mine + '; install the agent again on the Setup tab only if the release notes say the agent changed)' : '') });
  }

  function renderDetails() {
    const box = $('bl-details-box');
    box.textContent = '';
    renderPanelSelf();
    $('bl-details-read').disabled = detailsBusy;
    $('bl-details-when').textContent = details && details.updated ? 'Updated ' + new Date(details.updated).toLocaleString() : '';
    const panels = details && Array.isArray(details.panels) ? details.panels : [];
    const switches = details && Array.isArray(details.switches) ? details.switches : [];
    if (!panels.length && !switches.length) {
      box.append(el('p', { class: 'small' }, 'No readings yet. Press "Read again". The plugin has to be running with the mesh switches or a panel turned on (', tabLink('setup', 'Setup tab'), '): press Save and restart the plugin\'s child bridge; it reads a short while after it starts, then about once an hour. For the panels, the panel agent must be installed again on the Setup tab if it was installed with an older version.'));
      return;
    }
    const summary = edits.detailsSummary(details);
    box.append(el('p', { class: 'small mb-1' + (summary.missing.length ? ' text-danger' : ''), text: summary.text + (summary.missing.length ? ' Not read: ' + summary.missing.join(', ') + '.' : '') }));
    // A table with no column titles (name and value) has no title row, and isn't stretched across the page.
    const table = (head, rows) => el('div', { class: 'table-responsive mb-2', style: head.some(Boolean) ? '' : 'max-width: 32rem' }, el('table', { class: 'table table-sm align-middle' },
      head.some(Boolean) ? el('thead', {}, el('tr', {}, ...head.map((h) => el('th', { text: h })))) : null, el('tbody', {}, ...rows.map((r) => el('tr', {}, ...r.map((c) => el('td', { text: c })))))));
    // One section per panel, folded (open with only one panel, or once opened: kept across redraws).
    for (const p of panels) {
      const section = el('details', { class: 'mt-2' });
      const gist = p.error ? "couldn't be read" : p.details ? 'read' + (p.read ? ' ' + new Date(p.read).toLocaleString() : '') : 'not read yet';
      section.append(el('summary', { class: 'fw-semibold' }, document.createTextNode('Panel: ' + p.name + ' '), el('span', { class: 'small bl-muted fw-normal', text: gist }), agentBadge(p)));
      section.open = detailsOpen.has(p.name) ? detailsOpen.get(p.name) : panels.length === 1;
      section.addEventListener('toggle', () => detailsOpen.set(p.name, section.open));
      box.append(section);
      if (p.error) {
        section.append(el('p', { class: 'small text-danger mb-1', text: "Couldn't read it: " + p.error + (p.read ? ' (last read ' + new Date(p.read).toLocaleString() + ')' : '') }));
        section.append(el('p', { class: 'small bl-muted', text: "Check this panel's badge on the Setup tab: its agent may need to be installed again." }));
      }
      const d = p.details;
      if (!d) {
        // The panel's motion is pushed live: it shows even when its details could not be read.
        if (p.motion) section.append(table(['', ''], [['Motion now', edits.motionNowText(p.motion, Date.now())], ['Last motion', edits.lastMotionText(p.motion, Date.now())]]));
        continue;
      }
      const s = d.sensor;
      const t = d.temps;
      const rows = [
        ['Motion sensor: no motion below', show(s.low)], ['Motion sensor: motion above', show(s.high)],
        ['Motion now', edits.motionNowText(p.motion, Date.now())], ['Last motion', edits.lastMotionText(p.motion, Date.now())],
        ['Motion level', edits.panelLevelText(p.motion, s, Date.now())],
        ['Screen motion detection', show(s.screen)], ['Lights motion detection', show(s.lights)],
        ['Processor temperature', degrees(t.cpu)], ['Faceplate, coldest', degrees(t.faceplateMin)], ['Faceplate, hottest', degrees(t.faceplateMax)],
        ...(t.modules || []).map((m) => ['Module: ' + m.name, degrees(m.c)]),
      ];
      section.append(table(['', ''], rows));
      const fwRows = edits.firmwareRows(p.firmware);
      if (fwRows.length) {
        section.append(el('p', { class: 'small fw-semibold mb-1', text: 'Firmware (read only; the plugin never starts or stops an update)' }));
        section.append(table(['', ''], fwRows));
      }
      const lightRows = edits.panelLightRows(d);
      if (lightRows.length) {
        section.append(el('p', { class: 'small bl-muted mb-1', text: "The panel's own stored copy of each light record's motion thresholds and of its switch's status light (read only), with the switch that holds the record. A companion switch keeps a record named after the light it forwards to (sometimes with \" - (Line)\" added), so the same name can appear more than once. Compare with the switches below." }));
        section.append(table(['Light on the panel', 'Held by switch', 'No motion below', 'Motion above', 'Status light', 'Can be changed'],
          lightRows.map((m) => [m.name, m.owner || '–', show(m.low), show(m.high), show(appLevel(m.led)), m.lowSet && m.highSet ? 'yes' : m.lowSet || m.highSet ? 'partly' : 'no'])));
      } else if (d.meshLights === null) {
        section.append(el('p', { class: 'small bl-muted', text: "The panel's stored light thresholds weren't read this time (or this agent is older: install it again on the Setup tab)." }));
      }
      if (Array.isArray(d.meshAll) && d.meshAll.length) {
        const more = el('details', { class: 'mt-2' }, el('summary', { class: 'small', text: 'Everything the panel stores for the switches and lights (' + d.meshAll.length + (d.meshAll.length === 1 ? ' entry' : ' entries') + ', read only)' }));
        for (const m of d.meshAll) {
          more.append(el('div', { class: 'small mt-2' }, el('strong', { text: (m.name || m.id) + ' ' }), el('span', { class: 'bl-muted', text: '(' + m.device + ' / ' + m.id + ')' })));
          more.append(table(['Setting', 'Value', 'Can be changed'], m.vars.map((r) => [r.k, r.v, r.s ? 'yes' : 'no'])));
        }
        keepOpen(more, p.name + ':switches');
        section.append(more);
      }
      if (Array.isArray(d.panelAll) && d.panelAll.length) {
        const own = el('details', { class: 'mt-2' }, el('summary', { class: 'small', text: "Everything the panel itself stores: its motion sensor, screen and lights (" + d.panelAll.length + (d.panelAll.length === 1 ? ' entry' : ' entries') + ', read only)' }));
        for (const m of d.panelAll) {
          own.append(el('div', { class: 'small mt-2' }, el('strong', { text: (m.name || m.id) + ' ' }), el('span', { class: 'bl-muted', text: '(' + m.id + ')' })));
          own.append(table(['Setting', 'Value', 'Can be changed'], m.vars.map((r) => [r.k, r.v, r.s ? 'yes' : 'no'])));
        }
        keepOpen(own, p.name + ':own');
        section.append(own);
      }
    }
    if (switches.length) {
      box.append(el('h6', { class: 'mt-3', text: 'Switches' }));
      // One row per switch, one column per setting (a column nobody answers isn't shown).
      const cols = SWITCH_COLUMNS.filter(([key]) => switches.some((o) => o.values && o.values[key] !== null && o.values[key] !== undefined));
      const rows = switches.map((s) => {
        const v = s.values || {};
        const name = el('td', {}, el('div', { text: s.name }));
        if (s.companion) name.append(el('div', { class: 'small bl-muted', text: 'companion switch' }));
        if (s.error) name.append(el('div', { class: 'small text-danger', text: "Didn't answer" + (s.read ? ' (last read ' + new Date(s.read).toLocaleString() + ')' : '') + '.' }));
        else if (s.read) {
          const r = new Date(s.read);
          name.append(el('div', { class: 'small bl-muted', text: 'read ' + (r.toDateString() === new Date().toDateString() ? r.toLocaleTimeString() : r.toLocaleString()) }));
        }
        // The status light on the app's 0-100 scale, as on the Sensors tab
        const now = Date.now();
        return el('tr', {}, name, ...cols.map(([key]) => el('td', { text: edits.switchValueText(s, key, key === 'led' ? show(appLevel(v[key])) : show(v[key]), now) })));
      });
      box.append(el('div', { class: 'table-responsive' }, el('table', { class: 'table table-sm align-middle' },
        el('thead', {}, el('tr', {}, el('th', { text: 'Switch' }), ...cols.map(([, label]) => el('th', { text: label })))), el('tbody', {}, ...rows))));
    }
    const fw = edits.switchFirmwareRows(panels);
    if (fw.length) {
      box.append(el('h6', { class: 'mt-3', text: 'Switch firmware' }));
      box.append(el('p', { class: 'small bl-muted mb-1', text: "As the panels record it (read only). The build is the firmware's date; the last update is when a panel last updated the switch." }));
      const notes = fw.some((r) => r[4]);
      box.append(table(['Switch (Brilliant name)', 'Version', 'Build', 'Last updated', ...(notes ? ['Note'] : [])], fw.map((r) => (notes ? r : r.slice(0, 4)))));
    }
  }
  $('bl-details-read').addEventListener('click', detailsRequest);


  // ---------------------------------------------------------------- tuning (writes)

  // { updated, switches: [{ address, name, companion, values, previous, read, error }], result }
  let tuning = null;
  let tuningBusy = false;
  const tuningEdits = new Map(); // address:key -> typed
  const tuningSay = (ok, text, target, kind) => message($(target || 'bl-tuning-result'), ok, text, kind);

  async function loadTuning() {
    const answer = await ask('/tuning');
    if (answer.ok) tuning = answer.state;
    renderSensors();
  }

  async function tuningRequest(body, target) {
    if (tuningBusy) return;
    const toRow = (ok, text) => {
      if (!target) rowSay(body.address, ok, text); // the dim levels' card has its own message
    };
    tuningBusy = true;
    cancelWait = false;
    tuningSay(true, '', target);
    renderSensors();
    try {
      const sent = await ask('/tuning-request', body);
      if (!sent.ok) {
        toRow(false, sent.message);
        return tuningSay(false, sent.message, target);
      }
      const since = Date.now();
      const end = since + 120000;
      while (Date.now() < end) {
        tuningSay(true, waitText(since), target, 'info');
        await sleep(1000);
        if (cancelWait) {
          toRow(false, CANCELLED);
          return tuningSay(false, CANCELLED, target);
        }
        const answer = await ask('/tuning');
        if (!answer.ok || !answer.state) continue;
        tuning = answer.state;
        const r = tuning.result;
        if (r && r.id === sent.id) {
          if (r.ok && body.address !== undefined && body.action === 'set') tuningEdits.delete(body.address + ':' + body.key);
          if (r.ok && body.action === 'panel-set') tuningEdits.delete('panel:' + body.address + ':' + body.key);
          toRow(r.ok, r.message);
          tuningSay(r.ok, r.message, target);
          return r.ok;
        }
      }
      toRow(false, PLUGIN_SILENT);
      tuningSay(false, PLUGIN_SILENT, target);
    } finally {
      tuningBusy = false;
      renderSensors();
    }
  }

  function renderSensors() {
    renderLimits();
    renderDimLevels();
  }

  // After a change the plugin re-reads the panels itself: wait for that, then redraw.
  // Until then the rows say "Panels: updating…" (they hold the old values for a moment, which isn't a difference to fix).
  // A count, not a flag: a second change can start while the first is still waiting.
  let panelsSettling = 0;
  async function refreshPanelsAfterChange() {
    if (!copiesToPanels() || !(details && Array.isArray(details.panels) && details.panels.length)) {
      await loadDetails();
      return renderSensors();
    }
    panelsSettling++;
    renderSensors();
    try {
      await loadDetailsAfterChange();
    } finally {
      panelsSettling--;
    }
    renderSensors();
  }

  // ---------------------------------------------------------------- the panels' copy of each switch (writes)

  // What the panels store for a switch: found by its Brilliant name, then the start of its id (the switch's own entry
  // "switch_config:<id>" and its light's entry share it). Reads the Details tab's data.
  function panelCopyOf(panel, brilliant) {
    const all = panel.details && Array.isArray(panel.details.meshAll) ? panel.details.meshAll : null;
    if (!all || !brilliant) return null;
    const isSwitch = (m) => m.device === 'ble_mesh' && m.id.startsWith('switch_config:');
    const sw = all.filter((m) => isSwitch(m) && m.name === brilliant);
    if (sw.length !== 1) return null;
    const prefix = sw[0].id.slice('switch_config:'.length);
    if (prefix.length < 16) return null;
    const lights = all.filter((m) => m.device === 'ble_mesh' && !isSwitch(m) && m.id.startsWith(prefix) && m.vars.some((v) => v.k === 'motion_low_threshold'));
    if (lights.length > 1) return null;
    const light = lights[0] || { vars: [] }; // a switch without a light of its own still has its status light
    const num = (entry, name) => {
      const r = entry.vars.find((v) => v.k === name);
      const n = r ? Number(r.v) : NaN;
      return Number.isFinite(n) ? n : null;
    };
    const dimmable = light.vars.some((v) => v.k === 'dimmable' && v.v === '1');
    return { motionLow: num(light, 'motion_low_threshold'), motionHigh: num(light, 'motion_high_threshold'), led: num(sw[0], 'status_light_max_brightness'),
      dimMin: dimmable ? num(light, 'minimum_dim_level') : null, dimMax: dimmable ? num(light, 'maximum_dim_level') : null, dimmable };
  }

  // The panels' own units (0-1000), not the app's 0-100 used for the thresholds and the status light.
const DIM_ROWS = [['dimMin', 'Lowest level', RANGES.dimMin.min, RANGES.dimMin.max], ['dimMax', 'Highest level', RANGES.dimMax.min, RANGES.dimMax.max]];

  const renderDimLevels = () => {
    keepFocus($('bl-panelcopy-box'), drawDimLevels);
    // The lights' names come from the rules' list of lights: asked for once if the Rules tab hasn't been opened yet.
    if (!rulesState && !askedLights) {
      askedLights = true;
      ask('/rules').then((answer) => { if (answer.ok) { rulesState = answer.state; keepFocus($('bl-panelcopy-box'), drawDimLevels); } }).catch(() => {});
    }
  };
  let askedLights = false;
  function drawDimLevels() {
    const box = $('bl-panelcopy-box');
    box.textContent = '';
    const switches = details && Array.isArray(details.switches) ? details.switches : [];
    const panels = details && Array.isArray(details.panels) ? details.panels : [];
    if (!switches.length || !panels.length || !panels.some((p) => p.details && Array.isArray(p.details.meshAll))) {
      box.append(el('p', { class: 'small' }, 'Nothing from the panels yet. Press "Read from the switches and panels" above. It needs a panel set up with its agent on the ', tabLink('setup', 'Setup tab'), ' (installed again there if it was installed with an older version), and "Keep the panels in step with the switches" turned on (', tabLink('settings', 'Settings tab'), ').'));
      return;
    }
    let unmatched = 0; // switches no panel has a copy of under the name the plugin knows
    let editable = 0; // rows with a light that dims
    const tbody = el('tbody');
    // Every switch is listed, so the list can be checked against the Brilliant app; one that can't dim says why.
    const note = (s, why) => tbody.append(el('tr', {}, el('td', { class: 'bl-muted' }, el('div', { text: s.name }), el('div', { class: 'small', text: why })), el('td', { colspan: '3', class: 'small bl-muted', text: '' })));
    // The settings are the light's, not a switch's: one row per light, named as the plugin names the light, with the switches that control it underneath.
    const switchLabel = (x) => x.brilliant || x.name;
    const lightLabel = (x) => { const l = rulesState ? rulesState.lights.find((y) => y.address === x.address) : null; return l ? l.name : switchLabel(x); };
    const controlling = new Map(); // a light's switch address -> the companions that forward to it
    for (const sw of switches) if (sw.companion && sw.lightSwitch !== null && sw.lightSwitch !== undefined && switches.some((x) => x.address === sw.lightSwitch && !x.companion)) controlling.set(sw.lightSwitch, [...(controlling.get(sw.lightSwitch) || []), sw]);
    for (const sw of switches) {
      // A companion has no light of its own: its light is the one of the switch it forwards to, which has the row.
      let s = sw;
      let rowName = lightLabel(sw);
      let shares = '';
      if (!sw.companion) shares = 'Switches: ' + [sw, ...(controlling.get(sw.address) || [])].map(switchLabel).join(', ');
      if (sw.companion && controlling.has(sw.lightSwitch) && controlling.get(sw.lightSwitch).includes(sw)) continue;
      if (sw.companion) {
        const src = sw.lightSwitch !== null && sw.lightSwitch !== undefined ? switches.find((x) => x.address === sw.lightSwitch && !x.companion) : null;
        // The name word ("Test") goes on as it does on the plugin's own names, unless it is switched off.
        const word = config.nameSuffixOn === false || typeof config.nameSuffix !== 'string' ? '' : config.nameSuffix.trim().slice(0, 20);
        rowName = (sw.brilliant || sw.name) + (word ? ' ' + word : '');
        if (!src) { note({ name: rowName }, 'Companion: it dims the light of another switch, which is not known here.'); continue; }
        s = src;
        shares = 'Companion of ' + lightLabel(src);
      }
      const known = panels.map((p) => ({ name: p.name, copy: panelCopyOf(p, s.brilliant) })).filter((c) => c.copy);
      if (!known.length) { if (!sw.companion) unmatched++; note({ name: rowName }, "No panel holds a copy under this switch's name (renamed in the Brilliant app? read the panels again on the Setup tab)."); continue; } // no panel holds a copy under this name
      if (!known.every((c) => c.copy.dimmable)) { note({ name: rowName }, sw.companion ? 'Companion: ' + s.name + ' does not dim.' : 'Its light does not dim.'); continue; } // only lights that dim
      editable++;
      const hint = el('div', { class: 'small text-danger' });
      const cells = [el('td', {}, el('div', { text: rowName }), shares ? el('div', { class: 'small bl-muted', text: shares }) : null, hint)];
      const fields = [];
      for (const [key, label, min, max] of DIM_ROWS) {
        const theirs = known.map((c) => c.copy[key]);
        const same = theirs.every((v) => v === theirs[0]);
        const current = same && theirs[0] !== null && theirs[0] !== undefined ? theirs[0] : null;
        const id = 'panel:' + s.address + ':' + key;
        const typed = tuningEdits.has(id) ? tuningEdits.get(id) : current;
        const input = el('input', { type: 'number', min, max, step: 1, class: 'form-control form-control-sm', style: 'width: 6rem', value: typed === null || typed === undefined ? '' : String(typed), placeholder: same ? 'not read' : 'differs', 'aria-label': label + ' of ' + rowName, disabled: tuningBusy });
        const cell = el('td', {}, input);
        if (!same) cell.append(el('div', { class: 'small bl-differs', text: known.map((c) => c.name + ': ' + show(c.copy[key])).join(', ') }));
        fields.push({ key, min, max, id, input, current, same });
        cells.push(cell);
      }
      // One Apply per light: it applies whichever of the two was changed, one after the other with a pause between.
      const apply = el('button', { type: 'button', class: 'btn btn-primary btn-sm m-0', text: 'Apply' });
      const changes = () => fields.filter((f) => f.input.value !== '' && !(f.same && Number(f.input.value) === f.current));
      const valid = (f) => Number.isInteger(Number(f.input.value)) && Number(f.input.value) >= f.min && Number(f.input.value) <= f.max;
      const sync = () => {
        for (const f of fields) {
          if (f.input.value !== '' && !(f.same && Number(f.input.value) === f.current)) tuningEdits.set(f.id, Number(f.input.value)); else tuningEdits.delete(f.id);
        }
        const todo = changes();
        apply.disabled = tuningBusy || !todo.length || !todo.every(valid);
        hint.textContent = todo.every(valid) ? '' : 'Whole numbers: lowest ' + rangeText(RANGES.dimMin) + ', highest ' + rangeText(RANGES.dimMax) + '.';
      };
      for (const f of fields) f.input.addEventListener('input', sync);
      apply.addEventListener('click', async () => {
        let any = false;
        const todo = changes();
        for (let i = 0; i < todo.length; i++) {
          if (i) await sleep(PAUSE_BETWEEN_WRITES_MS);
          if (await tuningRequest({ action: 'panel-set', address: s.address, key: todo[i].key, value: Number(todo[i].input.value) }, 'bl-dim-result')) any = true;
        }
        if (any) await refreshPanelsAfterChange();
      });
      sync();
      cells.push(el('td', {}, apply));
      tbody.append(el('tr', {}, ...cells));
    }
    // The panels' own lights: each panel keeps a dim range for them too.
    for (const p of panels) {
      const loads = p.details && Array.isArray(p.details.loads) ? p.details.loads : [];
      // A light hidden in the settings (not shown in Home) is left out here too: listed by the panel's id for it, or by its name.
      const device = devices().find((d) => String(d.name || '').trim().toLowerCase() === String(p.name || '').trim().toLowerCase());
      const hiddenHere = device && Array.isArray(device.hide) ? device.hide.map((n) => String(n).trim().toLowerCase()) : [];
      for (const l of loads) {
        if (hiddenHere.includes(String(l.name || '').trim().toLowerCase()) || (l.id && hiddenHere.includes(String(l.id).trim().toLowerCase()))) continue;
        if (l.dimmable !== true || typeof l.dimMin !== 'number' || typeof l.dimMax !== 'number') continue;
        editable++;
        const hint = el('div', { class: 'small text-danger' });
        const say = el('div', { class: 'small' });
        const cells = [el('td', {}, el('div', { text: l.name }), el('div', { class: 'small bl-muted', text: 'on ' + p.name }), hint, say)];
        const fields = [];
        for (const [key, label, min, max] of DIM_ROWS) {
          const current = key === 'dimMin' ? l.dimMin : l.dimMax;
          const settable = key === 'dimMin' ? l.dimMinSet : l.dimMaxSet;
          const id = p.name + ':' + l.id + ':' + key;
          const typed = selfEdits.has(id) ? selfEdits.get(id) : current;
          const input = el('input', { type: 'number', min, max, step: 1, class: 'form-control form-control-sm', style: 'width: 6rem', value: String(typed), 'aria-label': label + ' of ' + l.name + ' on the ' + p.name + ' panel', disabled: selfBusy || tuningBusy || !settable });
          fields.push({ key, min, max, id, input, current });
          cells.push(el('td', {}, input));
        }
        const apply = el('button', { type: 'button', class: 'btn btn-primary btn-sm m-0', text: 'Apply' });
        const changes = () => fields.filter((f) => f.input.value !== '' && Number(f.input.value) !== f.current);
        const valid = (f) => Number.isInteger(Number(f.input.value)) && Number(f.input.value) >= f.min && Number(f.input.value) <= f.max;
        const sync = () => {
          for (const f of fields) {
            if (f.input.value !== '' && Number(f.input.value) !== f.current) selfEdits.set(f.id, Number(f.input.value)); else selfEdits.delete(f.id);
          }
          const todo = changes();
          apply.disabled = selfBusy || tuningBusy || !todo.length || !todo.every(valid);
          hint.textContent = todo.every(valid) ? '' : 'Whole numbers: lowest ' + rangeText(RANGES.dimMin) + ', highest ' + rangeText(RANGES.dimMax) + '.';
        };
        for (const f of fields) f.input.addEventListener('input', sync);
        const shown = selfSays.get(p.name + ':' + l.id + ':dimMin') || selfSays.get(p.name + ':' + l.id + ':dimMax');
        if (shown) { say.textContent = shown.text; say.className = 'small ' + (shown.ok ? 'text-success' : 'text-danger'); }
        apply.addEventListener('click', async () => {
          const todo = changes();
          // The lowest must stay below the highest at every step: when both change, the end that makes room goes first.
          const lowNew = todo.find((f) => f.key === 'dimMin');
          const highNew = todo.find((f) => f.key === 'dimMax');
          if (lowNew && highNew && Number(lowNew.input.value) >= l.dimMax) todo.reverse();
          for (let i = 0; i < todo.length; i++) {
            if (i) await sleep(PAUSE_BETWEEN_WRITES_MS);
            await selfChange(p.name, todo[i].key, Number(todo[i].input.value), undefined, l.id);
            const said = selfSays.get(p.name + ':' + l.id + ':' + todo[i].key);
            if (said && !said.ok) break; // the first one's refusal stays on screen, the second is not tried
          }
        });
        sync();
        cells.push(el('td', {}, apply));
        tbody.append(el('tr', {}, ...cells));
      }
    }
    if (!editable) {
      box.append(el('p', { class: 'small', text: unmatched === switches.filter((x) => !x.companion).length
        ? "The panels hold no copy under any of the plugin's switch names, so no light can be listed. This usually means switches were renamed in the Brilliant app: read the panels again on the Setup tab (tick \"Read my switches\") so the plugin learns the new names."
        : 'None of the switches found on the panels is a dimmable light.' + (unmatched ? ' ' + unmatched + ' of ' + switches.length + " switch(es) couldn't be matched to a panel by name (renamed in the Brilliant app? read the panels again on the Setup tab)." : '') }));
      return;
    }
    box.append(el('div', { class: 'table-responsive' }, el('table', { class: 'table table-sm align-middle' },
      el('thead', {}, el('tr', {}, el('th', { text: 'Light' }), ...DIM_ROWS.map((r) => el('th', {}, el('div', { text: r[1] }), el('div', { class: 'small bl-muted fw-normal', text: r[2] + ' to ' + r[3] }))), el('th', {}))), tbody)));
  }

  // Tabs: Setup and Sensors (each a card alone, so the page stays short) and Settings (the settings form alone).
  // The form shows the settings as the card left them, saved or not.
  let tab = 'setup';
  // ---------------------------------------------------------------- rules (motion lighting)

  let rulesState = null; // what the plugin published: its lights and sensors, and what each rule did lately
  const ruleStatusEls = new Map(); // rule index -> the line that says what it did last
  const ruleBrilliantEls = new Map(); // rule index -> the line about Brilliant's own motion lighting
  const ruleActivityEls = new Map(); // rule index -> the list of its last decisions
  const sameText = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  const findLight = (ref) => (rulesState ? rulesState.lights.find((l) => String(l.address) === String(ref).trim() || l.names.some((n) => sameText(n, ref))) : undefined);
  const stateOfRule = (r) => {
    if (!rulesState) return null;
    const ref = r && r.light !== undefined ? r.light : '';
    const light = findLight(ref);
    return light ? rulesState.rules.find((x) => x.light === light.address) || null : null;
  };
  function ruleStatusText(r) {
    if (!(config.motionRules && config.motionRules.enabled)) return 'Not running: the motion rules are off.';
    if (!rulesState) return 'No answer from the plugin yet. Save: a running plugin picks the rules up within a few seconds (if it doesn\'t, restart its child bridge).';
    if (!rulesState.enabled) return 'Not running yet: save, and the plugin picks the rules up within a few seconds.';
    const st = stateOfRule(r);
    if (!st) return 'Not running: the plugin has no rule for this light (see the notes above, or it was just added: a running plugin picks up saved rules within a few seconds).';
    if (st.preview && !(r && r.preview === true)) return 'Still in test mode: the plugin picks up the change within a few seconds.';
    if (st.preview) return 'Test mode: nothing is switched. It would be ' + (st.on ? 'on' : 'off') + ' now. ' + (st.lastDecision ? 'Last (with the settings of that moment): ' + st.lastDecision + '.' : 'Nothing decided yet.') + (r && r.mode === 'vacancy' ? ' (A vacancy rule switches nothing on by itself, and test mode ignores the real light, so it has nothing to show.)' : '');
    if (r && r.preview === true) return 'Not in test mode yet: the plugin picks up the change within a few seconds.';
    const now = st.on === null ? 'state not known yet' : st.on ? 'on' : 'off';
    return 'Now: ' + now + (st.waiting ? ', waiting for quiet after being switched off' : '') + '. ' + (st.lastDecision ? 'Last (with the settings of that moment): ' + st.lastDecision + '.' : 'Nothing done yet.') + (st.warning ? ' It keeps failing to switch this light: see the log.' : '');
  }
  // The last few decisions of a rule, newest first (empty when there are none).
  function showActivity(node, r) {
    const st = stateOfRule(r);
    const list = st && Array.isArray(st.activity) ? st.activity : [];
    node.replaceChildren();
    if (list.length < 2) return; // one decision is already in the status line
    node.append(el('div', { class: 'small fw-semibold', text: 'Recent' }), ...list.map((t) => el('div', { class: 'small bl-muted', text: t })));
  }
  // What the panels say about Brilliant's own motion lighting for the rule's light: [text, kind].
  const clock = (secs) => (secs === null || secs === undefined ? '?' : String(Math.floor(secs / 3600)).padStart(2, '0') + ':' + String(Math.floor((secs % 3600) / 60)).padStart(2, '0'));
  // A window end as the Brilliant app words it: code 0 is a clock time, 1 sunrise, 2 sunset (checked against the app); any other code is shown as stored.
  const windowEnd = (secs, type) => {
    const offset = secs ? ' (+' + clock(secs) + ' as stored)' : '';
    return type === 0 ? clock(secs) : type === 1 ? 'sunrise' + offset : type === 2 ? 'sunset' + offset : type === null || type === undefined ? clock(secs) + ' (kind not read)' : 'code ' + type + ' (' + clock(secs) + ')';
  };
  function windowText(b) {
    const w = (b.windows || []).map((x) => (x.days.length === 7 ? 'every day' : 'days ' + x.days.join(',') + ' (as stored)') + ' ' + x.ranges.map((g) => windowEnd(g.start, g.startType) + ' to ' + windowEnd(g.end, g.endType)).join(' and '));
    return w.length ? ' [' + w.join('; ') + ']' : '';
  }
  function brilliantLine(r) {
    const light = rulesState ? findLight(r && r.light !== undefined ? r.light : '') : undefined;
    const b = light && rulesState.brilliant ? rulesState.brilliant.find((x) => x.light === light.address) : undefined;
    if (!b) return ["Brilliant's own motion lighting: can't tell for this light (the panels aren't connected in the plugin, the panel agent is an older version, or the panel didn't say clearly). Check the light's Motion settings in the Brilliant app and turn motion lighting off there.", 'unknown'];
    if (!b.active) return ["Brilliant's own motion lighting is off for this light (as the panel stores it).", 'off'];
    const what = b.on && b.off ? 'turns it on and off' : b.on ? 'turns it on' : 'turns it off';
    return ["Brilliant's own motion lighting is ON for this light: motion " + what + (b.seconds ? ', off after ' + Math.round(b.seconds / 6) / 10 + ' min' : '') + (b.limited ? ', only in a time window' : '') + windowText(b) + '. Turn it off in the Brilliant app, or Brilliant and these rules will both switch this light.', 'on'];
  }
  function showBrilliant(node, r) {
    const [text, kind] = brilliantLine(r);
    const preview = r && r.preview === true;
    // A preview rule switches nothing, so Brilliant's own lighting being on is no clash: it is what to compare with.
    node.textContent = preview && kind === 'on' ? 'Test mode, so both can run side by side. ' + text.replace(/ Turn it off in the Brilliant app, or Brilliant and these rules will both switch this light\.$/, '') : text;
    node.className = 'small mb-2 ' + (kind === 'on' && !preview ? 'text-danger fw-semibold' : 'bl-muted');
  }
  function updateRuleStatuses() {
    const rs = (config.motionRules && config.motionRules.rules) || [];
    for (const [i, node] of ruleStatusEls) if (rs[i]) node.textContent = ruleStatusText(rs[i]);
    for (const [i, node] of ruleBrilliantEls) if (rs[i]) showBrilliant(node, rs[i]);
    for (const [i, node] of ruleActivityEls) if (rs[i]) showActivity(node, rs[i]);
    showClashes();
  }
  // The last motion the rules heard (the plugin keeps the list and publishes it): time, sensor or input, light, what the rules did.
  function renderMotionList() {
    const box = $('bl-rules-motion');
    if (!box) return;
    box.replaceChildren();
    if (!rulesState) return void box.append(el('div', { class: 'bl-muted', text: 'No answer from the plugin yet.' }));
    if (!Array.isArray(rulesState.motion)) return void box.append(el('div', { class: 'bl-muted', text: "This plugin version doesn't report recent motion; restart it after updating." }));
    if (!rulesState.motion.length) return void box.append(el('div', { class: 'bl-muted', text: 'Nothing yet. A line appears when a sensor or input that a rule uses sees motion.' }));
    const today = new Date().toDateString();
    const when = (ms) => {
      const d = new Date(ms);
      const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
      return d.toDateString() === today ? time : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
    };
    const rows = rulesState.motion.map((m) => el('tr', {}, el('td', { class: 'text-nowrap', text: when(m.at) }), el('td', { text: m.source }), el('td', { text: m.light }), el('td', { text: m.outcome + (m.count > 1 ? ' (' + m.count + ' times)' : '') })));
    box.append(el('div', { class: 'table-responsive' }, el('table', { class: 'table table-sm mb-0', style: 'min-width: 34rem' }, el('thead', {}, el('tr', {}, el('th', { text: 'Last seen' }), el('th', { text: 'Sensor or input' }), el('th', { text: 'Light' }), el('th', { text: 'What the rules did' }))), el('tbody', {}, ...rows))));
  }
  // Every switch the panels hold motion records for (by the switch's name in the Brilliant app), with the light each record is for
  // and what it says, then the plugin's devices no panel says anything about. Nothing is changed here.
  function renderBrilliantList() {
    const box = $('bl-rules-brilliant');
    box.replaceChildren();
    const records = rulesState && Array.isArray(rulesState.records) ? rulesState.records : [];
    const norm = (t) => String(t || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const bySwitch = new Map();
    for (const r of records) bySwitch.set(r.switch || '?', [...(bySwitch.get(r.switch || '?') || []), r]);
    for (const sw of [...bySwitch.keys()].sort((x, y) => x.localeCompare(y))) {
      const wrap = el('div', { class: 'mb-2' });
      wrap.append(el('div', { class: 'fw-semibold', text: sw }));
      for (const r of bySwitch.get(sw)) {
        const active = (r.on || r.off) && !r.unreadable;
        const own = r.host && norm(r.host) === norm(sw);
        const target = 'light "' + r.light + '"' + (r.panelLight ? ' (not a mesh light: a light of the panel itself, or of another kind)' : r.host && !own ? ' (on switch "' + r.host + '")' : '');
        const what = r.unreadable ? "can't tell (the record couldn't be read, or the light's switch has no clear name)"
          : !r.host && !r.panelLight ? "can't tell (the panel agent is older than beta.54: update it on the Setup tab)"
          : !active ? 'off (the stored default)'
            : 'ON: motion turns it on' + (r.on && r.off ? ' and off' : r.off ? ' (off only)' : '') + (r.seconds ? ', off after ' + Math.round(r.seconds / 6) / 10 + ' min' : '') + (r.limited && !r.window ? ', only in a time window (hours not read)' : '') + windowText({ windows: r.window ? [r.window] : [] });
        wrap.append(el('div', { class: active ? 'text-danger ms-3' : 'bl-muted ms-3', text: target + ': ' + what }));
      }
      box.append(wrap);
    }
    // The plugin's own devices (by every name it knows) that no record is stored under or points to.
    const seen = new Set(records.flatMap((r) => [norm(r.switch), norm(r.host)]));
    const devices = [...(rulesState ? rulesState.lights : []), ...(rulesState ? rulesState.sensors : [])]
      .filter((d) => d.address > 0) // a panel's own sensor has no switch record to look for
      .filter((d, i, all) => all.findIndex((o) => o.address === d.address) === i)
      .filter((d) => !d.names.some((n) => seen.has(norm(n))));
    if (!records.length) box.append(el('div', { class: 'bl-muted mb-2', text: "No motion records from any panel yet (older panel agent, panels not read yet, or none stored): can't tell for any light. Update the helper on the Setup tab and wait about 10 minutes." }));
    if (devices.length) box.append(el('div', { class: 'bl-muted', text: 'No record from any panel for: ' + devices.map((d) => d.name).sort((x, y) => x.localeCompare(y)).join(', ') + '.' }));
    // Host names the panels use that none of the plugin's devices knows: usually a switch renamed in the Brilliant app.
    const known = new Set([...(rulesState ? rulesState.lights : []), ...(rulesState ? rulesState.sensors : [])].flatMap((d) => d.names.map(norm)));
    const unknownHosts = [...new Set(records.map((r) => (r.host || '').trim()).filter((h) => h && !known.has(norm(h))))].sort((x, y) => x.localeCompare(y));
    if (devices.length && unknownHosts.length) box.append(el('div', { class: 'bl-muted mt-1', text: 'The panels call these switches: ' + unknownHosts.join(', ') + ". If you renamed switches in the Brilliant app, read the panels again on the Setup tab so the plugin learns the new names; until then it can't match their records." }));
  }
  // Motion inputs and the place for sunset and sunrise: the rest of the motion settings, kept on this tab.
  // A change is tried on a copy first, so a mistake shows as a message here and nothing is saved.
  const tryEdit = (box, change) => {
    try {
      change(JSON.parse(JSON.stringify(config)));
    } catch (err) {
      message(box, false, err instanceof Error ? err.message : 'Not possible.', 'warning');
      box.setAttribute('role', 'alert');
      return false;
    }
    message(box, true, '');
    return true;
  };
  // The input list is drawn again after every change: say what happened (for a screen reader) and put the cursor back in the name box.
  let focusNewInput = false;
  const inputsStatus = (text) => { focusNewInput = true; const live = $('bl-rules-inputs-status'); if (live) live.textContent = text; };
  function renderInputsAndPlace() {
    const cfg = edits.rulesCfg(config);
    const inputsBox = $('bl-rules-inputs');
    const typing = (box) => { const a = document.activeElement; return !!a && box.contains(a) && a.tagName === 'INPUT' && a.value !== ''; };
    if (inputsBox && !typing(inputsBox)) {
      inputsBox.replaceChildren();
      const names = Array.isArray(cfg.inputs) ? cfg.inputs.filter((n) => typeof n === 'string' && n.trim()) : [];
      const problem = el('div', { class: 'mt-1', style: 'display: none' });
      if (names.length && cfg.enabled !== true) inputsBox.append(el('div', { class: 'alert alert-warning small', role: 'alert', text: 'The motion rules are off, so these switches do not exist in Home yet. Turn the motion rules on (top of this tab), Save, and restart the child bridge.' }));
      if (!names.length) inputsBox.append(el('div', { class: 'bl-muted mb-1', text: 'None yet.' }));
      for (const n of names) {
        const users = edits.linesUsing(config, n);
        const row = el('div', { class: 'mb-1' });
        const buttons = el('span', { class: 'd-inline-flex flex-wrap align-items-center gap-2' });
        const ask = el('button', { type: 'button', class: 'btn btn-elegant btn-sm m-0', 'aria-label': 'Remove the input ' + n, text: 'Remove' });
        buttons.append(ask);
        row.append(el('div', { class: 'd-flex flex-wrap align-items-center gap-2' }, el('span', { text: n }), buttons));
        if (users.length) row.append(el('div', { class: 'small bl-muted ms-1', text: 'Used by ' + users.join(', ') + '.' }));
        const warn = el('div', { class: 'small text-warning-emphasis ms-1', style: 'display: none' });
        row.append(warn);
        ask.addEventListener('click', () => {
          if (!users.length) { inputsStatus('Removed ' + n + '.'); mutate((c) => edits.removeInput(c, n)); return; }
          // A rule still listens to this name: say so, and let the person choose what happens to those lines.
          const yes = el('button', { type: 'button', class: 'btn btn-primary btn-sm m-0', text: 'Yes, take it off those lines too', onclick: () => { inputsStatus('Removed ' + n + ' and took it off those lines.'); mutate((c) => edits.removeInput(c, n, true)); } });
          buttons.replaceChildren(
            yes,
            el('button', { type: 'button', class: 'btn btn-secondary btn-sm m-0', text: 'No, remove only the input', onclick: () => { inputsStatus('Removed ' + n + '.'); mutate((c) => edits.removeInput(c, n, false)); } }),
            el('button', { type: 'button', class: 'btn btn-elegant btn-sm m-0', text: 'Cancel', onclick: () => renderInputsAndPlace() }),
          );
          warn.textContent = '\u201c' + n + '\u201d is used by ' + users.join(', ') + '. Take it off those lines as well? If you only remove the input, those lines stop working until you pick another sensor.';
          warn.style.display = '';
          warn.setAttribute('role', 'alert');
          yes.focus();
        });
        inputsBox.append(row);
      }
      const name = el('input', { type: 'text', class: 'form-control form-control-sm', style: 'max-width: 20rem', maxlength: '100', placeholder: 'Name of the input switch', 'aria-label': 'Name of a new motion input' });
      const add = () => { if (tryEdit(problem, (c) => edits.addInput(c, name.value))) { const v = name.value; name.value = ''; inputsStatus('Added ' + v.trim() + '.'); mutate((c) => edits.addInput(c, v)); } };
      name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
      inputsBox.append(el('div', { class: 'd-flex flex-wrap align-items-center gap-2 mt-1' }, name, el('button', { type: 'button', class: 'btn btn-primary btn-sm m-0', text: 'Add input', onclick: add })), problem);
      if (focusNewInput) { focusNewInput = false; name.focus(); }
    }
    const smoothBox = $('bl-rules-smooth');
    if (smoothBox && !typing(smoothBox)) keepFocus(smoothBox, () => smoothBox.replaceChildren(smoothingPanel(null)));
    const placeBox = $('bl-rules-place');
    if (placeBox && !typing(placeBox)) {
      placeBox.replaceChildren();
      const problem = el('div', { class: 'mt-1', style: 'display: none' });
      const field = (label, value) => el('input', { type: 'text', inputmode: 'decimal', class: 'form-control form-control-sm', style: 'width: 9rem', id: 'bl-place-' + label.toLowerCase(), 'aria-label': label, placeholder: label === 'Latitude' ? 'for example 40.71' : 'for example -74.01', value: value === undefined || value === null ? '' : String(value) });
      const lat = field('Latitude', cfg.latitude);
      const lon = field('Longitude', cfg.longitude);
      const apply = () => {
        const noLat = lat.value.trim() === '';
        const noLon = lon.value.trim() === '';
        if (noLat !== noLon) {
          const saved = cfg.latitude !== undefined && cfg.longitude !== undefined;
          message(problem, true, saved ? 'Not changed yet: clear both boxes to go back to this computer\'s time zone, or fill both.' : 'Now the other one: latitude and longitude go together.', 'info');
          return;
        }
        if (tryEdit(problem, (c) => edits.setLocation(c, lat.value, lon.value))) { const a = lat.value; const b = lon.value; mutate((c) => edits.setLocation(c, a, b)); }
      };
      for (const f of [lat, lon]) f.addEventListener('change', apply);
      const labelled = (text, input) => el('div', {}, el('label', { class: 'small bl-muted d-block mb-0', for: input.id, text }), input);
      placeBox.append(el('div', { class: 'd-flex flex-wrap align-items-end gap-2' }, labelled('Latitude', lat), labelled('Longitude', lon)), problem);
    }
  }
  function renderRules() {
    renderInputsAndPlace();
    renderBrilliantList();
    renderMotionList();
    const cfg = edits.rulesCfg(config);
    $('bl-rules-on').checked = cfg.enabled === true;
    const notes = [];
    if (rulesState && rulesState.problems.length) notes.push(...rulesState.problems.map((p) => 'Not used: ' + p + '.'));
    if (rulesState && rulesState.sun) notes.push('Sunset and sunrise follow ' + rulesState.sun + '.');
    if (!rulesState || (!rulesState.lights.length && !rulesState.sensors.length)) notes.push('The plugin has not told this page which lights and sensors it has yet. Restart the plugin\'s child bridge with the switches turned on (Setup tab), then reopen this page; until then type their names.');
    message($('bl-rules-note'), true, notes.join(' '), 'info');
    const box = $('bl-rules-list');
    ruleStatusEls.clear();
    ruleBrilliantEls.clear();
    ruleActivityEls.clear();
    showClashes();
    $('bl-rules-undo').style.display = undoSnap ? '' : 'none';
    keepFocus(box, () => {
      box.replaceChildren();
      const rules = cfg.rules;
      if (!rules.length) box.append(el('p', { class: 'small bl-muted', text: 'No rules yet. Add one for a light.' }));
      rules.forEach((r, i) => box.append(ruleCard(r, i)));
    });
  }
  // One change at a time: a second click before the redraw would act on the old buttons and their old places in the list.
  let mutating = false;
  let undoSnap = null; // { snap } what the rules were before the last change made here
  const mutate = async (change) => {
    if (mutating) return;
    mutating = true;
    try {
      const snap = JSON.stringify(config.motionRules === undefined ? null : config.motionRules);
      await save((c) => { change(c); });
      undoSnap = { snap };
    } finally {
      mutating = false;
      renderRules();
    }
  };
  async function undoRules() {
    if (!undoSnap || mutating) return;
    const { snap } = undoSnap;
    undoSnap = null;
    mutating = true;
    try {
      await save((c) => { const v = JSON.parse(snap); c.motionRules = v === null ? {} : v; });
    } finally {
      mutating = false;
      renderRules();
    }
  }
  // A labelled field with room for what is wrong with it (shown under the box; nothing is saved while it is wrong).
  const field = (label, control, help) => el('div', { class: 'mb-2' }, el('label', { class: 'form-label small mb-1', text: label }), control, help ? el('div', { class: 'form-text', text: help }) : null);
  const openSmoothing = new Set(); // which smoothing folds are open ('global' or a rule's light), kept across the redraws
  /** The smoothing boxes with a small graph of the curve: for one rule (i = its place) or for all rules (i = null). */
  function smoothingPanel(i) {
    const own = i === null ? edits.rulesCfg(config).smoothing || {} : (edits.rulesCfg(config).rules[i] || {}).smoothing || {};
    const eff = edits.effectiveSmoothing(config, i);
    const select = (key, choices) => {
      const sel = el('select', { class: 'form-select form-select-sm', style: 'width: auto', 'aria-label': key === 'scale' ? 'Scale of the change' : 'Easing of the change' });
      sel.append(el('option', { value: '', text: i === null ? 'default' : 'default (' + eff[key] + ')' }));
      for (const [value, text] of choices) sel.append(el('option', { value, text }));
      sel.value = own[key] === undefined ? '' : String(own[key]);
      sel.addEventListener('change', () => mutate((c) => edits.setSmoothing(c, i, key, sel.value)));
      return sel;
    };
    const number = (key, min, max, step, label) => {
      const input = el('input', { class: 'form-control form-control-sm bl-narrow', type: 'number', min: String(min), max: String(max), step: String(step), 'aria-label': label, placeholder: eff[key] === undefined ? '' : String(eff[key]) });
      input.value = own[key] === undefined ? '' : String(own[key]);
      return checkedField('', input, 'smoothing.' + key, (v) => mutate((c) => edits.setSmoothing(c, i, key, v)));
    };
    const rule = i === null ? null : edits.rulesCfg(config).rules[i];
    const levels = rule && rule.profiles ? rule.profiles.map((p) => Number(p.brightness)).filter((b) => b >= 1 && b <= 100) : [];
    const from = levels.length > 1 && levels[0] !== levels[1] ? levels[1] : 30;
    const to = levels.length > 1 && levels[0] !== levels[1] ? levels[0] : 100;
    const pts = [];
    for (let k = 0; k <= 60; k++) pts.push((k * 4).toFixed(1) + ',' + (64 - (edits.curveLevel(eff, from, to, k / 60) / 100) * 60).toFixed(1));
    const graph = el('div', { class: 'mt-1' });
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    for (const [k, v] of [['viewBox', '0 0 244 68'], ['width', '244'], ['height', '68'], ['role', 'img'], ['aria-label', 'Brightness during a change from ' + from + ' % to ' + to + ' %'], ['style', 'max-width: 100%']]) svg.setAttribute(k, v);
    const frame = document.createElementNS(ns, 'rect');
    for (const [k, v] of [['x', '0'], ['y', '0'], ['width', '244'], ['height', '68'], ['fill', 'none'], ['stroke', 'currentColor'], ['opacity', '0.25']]) frame.setAttribute(k, v);
    const line = document.createElementNS(ns, 'polyline');
    for (const [k, v] of [['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2'], ['points', pts.join(' ')]]) line.setAttribute(k, v);
    svg.append(frame, line);
    graph.append(svg);
    const row = (label, ...children) => el('div', { class: 'd-flex flex-wrap align-items-start gap-2 mb-1' }, el('span', { class: 'pt-1 small', style: 'min-width: 11rem', text: label }), ...children);
    const openKey = i === null ? 'global' : String(rule && rule.light);
    const details = el('details', { class: 'mt-2' },
      el('summary', { class: 'small', text: 'Smoothing (advanced)' }),
      row('Scale', select('scale', [['geometric', 'geometric: equal percent steps'], ['linear', 'linear: a straight line in percent'], ['lightness', 'lightness: equal steps of perceived lightness']])),
      row('Easing', select('ease', [['none', 'none'], ['in', 'in: slow start'], ['out', 'out: slow end'], ['inOut', 'in and out: slow start and end']]), number('power', 1, 6, 0.1, 'Easing strength 1 to 6')),
      row('Seconds between steps', number('stepSeconds', 5, 120, 1, 'Seconds between steps')),
      row('Largest step (%)', number('maxStep', 1, 20, 1, 'Largest step in percentage points')),
      el('div', { class: 'small bl-muted', text: 'Empty boxes use the default for all rules, then the built-in one. The last step of a change always lands on the new level, even if it is larger than the largest step (a very small largest step ends in one jump). The time between steps is approximate. Example: a change from ' + from + ' % to ' + to + ' %, left to right over the change time.' }),
      graph);
    details.open = openSmoothing.has(openKey);
    details.addEventListener('toggle', () => { if (details.open) openSmoothing.add(openKey); else openSmoothing.delete(openKey); });
    return details;
  }
  function checkedField(label, input, key, apply, help) {
    const err = el('div', { class: 'small text-danger', role: 'alert' });
    input.addEventListener('change', () => {
      const bad = edits.checkField(key, input.value);
      err.textContent = bad;
      if (!bad) apply(input.value.trim());
    });
    return el('div', { class: 'bl-field' }, label ? el('label', { class: 'form-label small mb-1', text: label }) : null, input, help ? el('div', { class: 'form-text', text: help }) : null, err);
  }
  // Which lights' cards are open, and which of their lines are being changed, by the light's name (places in the list shift).
  // Kept only while this page is open: the page stores nothing in the browser.
  const openLights = new Set();
  const editingLines = new Set(); // 'light name#line number'
  const someLines = new Set(); // lines being set to only some of the light's sensors
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  const minutesText = (m) => plural(m, 'minute', 'minutes');
  const ruleHold = (r) => (r.holdMinutes === undefined ? 5 : Number(r.holdMinutes));
  // '22:00' -> '10 PM', '06:30' -> '6:30 AM'
  const clock12 = (hhmm) => {
    const m = /^(\d\d):(\d\d)$/.exec(String(hhmm || ''));
    if (!m) return '?';
    const h = Number(m[1]);
    return (h % 12 === 0 ? 12 : h % 12) + (m[2] === '00' ? '' : ':' + m[2]) + (h < 12 ? ' AM' : ' PM');
  };
  const sensorNames = (p, sensors) => {
    const known = sensors.filter((s) => edits.profileHasSensor(p, s)).map((s) => s.name);
    const extra = (Array.isArray(p.sensors) ? p.sensors : []).filter((n) => !sensors.some((s) => edits.profileHasSensor({ sensors: [n] }, s))).map(String);
    return [...known, ...extra];
  };
  const joinOr = (names) => (names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' or ' + names[names.length - 1]);
  // The light's own sensors: every sensor any line listens to. A line either uses all of them or only some (a key per sensor: its address, or its text when the plugin doesn't know it).
  const keyOf = (entry, sensors) => { const s = sensors.find((x) => edits.profileHasSensor({ sensors: [entry] }, x)); return s ? 'a' + s.address : 'r' + String(entry).trim().toLowerCase(); };
  const profileKeys = (p, sensors) => new Set((Array.isArray(p.sensors) ? p.sensors : []).map((n) => keyOf(n, sensors)));
  function lightSensorList(profiles, sensors) {
    const seen = new Map();
    for (const p of profiles) for (const n of Array.isArray(p.sensors) ? p.sensors : []) {
      const k = keyOf(n, sensors);
      if (!seen.has(k)) { const sensor = sensors.find((x) => k === 'a' + x.address); seen.set(k, { key: k, label: sensor ? sensor.name : String(n) + ' (not found)', name: sensor ? sensor.name : String(n), known: !!sensor, sensor }); }
    }
    return [...seen.values()];
  }
  const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
  // Takes every entry that means this sensor out of one line (it may be listed by address or in other capitals).
  function dropSensor(c, i, j, u) {
    for (const n of [...(edits.rulesCfg(c).rules[i].profiles[j].sensors || [])]) if (keyOf(n, rulesState ? rulesState.sensors : []) === u.key) edits.setProfileSensor(c, i, j, n, false);
  }
  // "At night", "In daylight", "From 10 PM to 6 AM", "Any other time": how a line says when it applies.
  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const daysText = (p) => {
    if (!Array.isArray(p.days) || !p.days.length || p.days.length >= 7) return '';
    const key = p.days.join(',');
    return key === '1,2,3,4,5' ? ' on weekdays' : key === '0,6' ? ' on weekends' : ' on ' + p.days.map((d) => DAY_NAMES[d]).join(', ');
  };
  function whenWords(p, first) {
    const w = p.when || 'always';
    const days = daysText(p);
    return (w === 'sun' ? 'At night (sunset to sunrise)' : w === 'day' ? 'In daylight (sunrise to sunset)' : w === 'clock' ? 'From ' + clock12(p.from) + ' to ' + clock12(p.to) : first && !days ? 'At any time' : days ? 'At any time' : 'Any other time') + days;
  }
  // One line in plain words: [when, the rest] so the first part can be shown in bold.
  // What is wrong, or probably not meant, in a line: in red with a warning mark, or (what is only worth knowing) in grey with an info mark. The marks keep the difference from resting on colour alone.
  const lineFlags = (i, j) => edits.lineNotes(config, i, j).map((n) => el('div', { class: 'small mt-1 ' + (n.level === 'warn' ? 'bl-flag' : 'bl-muted'), role: 'note', text: (n.level === 'warn' ? '\u26A0 ' : '\u2139 ') + n.text }));
  function lineWords(r, p, j, sensors) {
    const names = sensorNames(p, sensors);
    const own = p.holdMinutes !== undefined && r.mode !== 'onOnly' ? ' It turns off after ' + minutesText(Number(p.holdMinutes)) + '.' : '';
    if (r.mode === 'vacancy') return [whenWords(p, j === 0), (names.length ? ': motion from ' + joinOr(names) + ' keeps the light on.' : ': no sensor chosen yet (pick at least one).') + own];
    return [whenWords(p, j === 0), (names.length ? ': when ' + joinOr(names) + ' sees motion, turn on at ' : ': no sensor chosen yet (pick at least one); it would turn on at ') + (p.brightness === undefined ? 100 : p.brightness) + ' % brightness.' + own];
  }
  // What happens to the level when the light is switched on by hand ('' when nothing does).
  const handOnWords = (r) => {
    if (r.preview === true) return '';
    const fixed = r.handOnPercent !== undefined && r.handOnPercent !== '';
    if (r.handOnFollowsProfile === true) return 'If you switch it on yourself, it is set to the brightness of the line that fits the time' + (fixed ? ', or ' + r.handOnPercent + ' % when no line fits.' : '; when no line fits, it stays as it comes.');
    return fixed ? 'If you switch it on yourself, it is set to ' + r.handOnPercent + ' %.' : '';
  };
  // Every rule about switching the light off, in plain words (the card's last line).
  const offWords = (r) => {
    const parts = [];
    if (r.mode === 'onOnly') parts.push('This rule never turns the light off.');
    else {
      parts.push('Turn it off after ' + minutesText(ruleHold(r)) + ' with no motion.' + (r.dimPercent !== undefined && r.dimPercent !== '' ? ' It dims to ' + r.dimPercent + ' % for ' + (r.dimSeconds === undefined || r.dimSeconds === '' ? 30 : r.dimSeconds) + ' seconds first.' : ''));
      if (r.mode !== 'vacancy') parts.push(r.offAfterManual === true ? 'A light you switched on yourself is turned off the same way.' : 'A light you switched on yourself stays on.');
    }
    if (r.mode !== 'vacancy' && r.rampMinutes !== undefined && r.rampMinutes !== '') parts.push('When the time line that fits changes to one with another brightness, a light that is on moves to it over ' + minutesText(Number(r.rampMinutes)) + ' (less if that line ends sooner)' + (r.rampHand === true ? ', from whatever level it has, including a level you set yourself or a light you switched on yourself. If you change its level during a change, that change stops for that light; between changes your level stays, and the next change takes it along again.' : '. A level you set yourself (Home, the wall dimmer) is left alone for that change; a light you switched on yourself follows only if it is still at the old line\'s brightness.'));
    if (r.mode !== 'vacancy' && handOnWords(r)) parts.push(handOnWords(r));
    if (r.mode !== 'vacancy') parts.push('If you switch it off yourself, it stays off ' + (r.stayOffMinutes !== undefined && r.stayOffMinutes !== '' ? 'for ' + minutesText(Number(r.stayOffMinutes)) + ', whatever the motion.' : 'until nobody has moved for ' + minutesText(ruleHold(r)) + ' (each motion starts that again).'));
    return parts.join(' ');
  };
  const brilliantClash = (r) => r.preview !== true && brilliantLine(r)[1] === 'on';
  // A rule needs attention (so its card opens by itself) when it has no light yet, or is working while Brilliant's own motion lighting still switches its light.
  const needsAttention = (r) => !findLight(r.light === undefined ? '' : String(r.light)) || brilliantClash(r);
  // The amber note at the top: working rules whose light Brilliant's own motion lighting still switches.
  function showClashes() {
    const box = $('bl-rules-clash');
    const names = ((config.motionRules && config.motionRules.rules) || []).filter(brilliantClash).map((r) => { const l = findLight(r.light); return l ? l.name : String(r.light); });
    box.replaceChildren();
    box.style.display = names.length ? '' : 'none';
    if (names.length) box.append(el('strong', { text: names.join(', ') + ': ' }), "Brilliant's own motion lighting is still on for " + (names.length === 1 ? 'this light' : 'these lights') + '. Turn it off in the Brilliant app, or Brilliant and this page will both switch ' + (names.length === 1 ? 'it' : 'them') + '.');
  }
  const rulesCfgRules = () => (config.motionRules && Array.isArray(config.motionRules.rules) ? config.motionRules.rules : []);
  function ruleCard(r, i) {
    const lights = rulesState ? rulesState.lights : [];
    const sensors = rulesState ? rulesState.sensors : [];
    const current = r.light === undefined ? '' : String(r.light);
    const found = findLight(current);
    const key = found ? found.name : '';
    const attention = needsAttention(r);
    const open = attention || (key !== '' && openLights.has(key));
    const card = el('section', { class: 'border rounded p-3 mb-3' + (attention ? ' border-warning' : '') });
    const title = found ? found.name : current ? current + ' (not found)' : 'New light';
    const toggle = open && attention ? null : el('button', { type: 'button', class: 'btn btn-secondary btn-sm m-0', text: open ? 'Close' : (Array.isArray(r.profiles) && r.profiles.length > 1 ? 'Edit / reorder' : 'Edit'), 'aria-expanded': open ? 'true' : 'false', onclick: () => { if (open) openLights.delete(key); else openLights.add(key); renderRules(); } });
    const seg = el('div', { class: 'btn-group', role: 'group', 'aria-label': 'Is ' + title + ' switched by this rule?' });
    for (const [label, isPreview] of [['Test mode', true], ['Live', false]]) {
      const on = (r.preview === true) === isPreview;
      seg.append(el('button', { type: 'button', class: 'btn btn-sm m-0 ' + (on ? 'btn-primary' : 'btn-secondary'), 'aria-pressed': on ? 'true' : 'false', text: (on ? '✓ ' : '') + label, onclick: () => { if (!on) mutate((c) => edits.setRuleField(c, i, 'preview', isPreview ? true : '')); } }));
    }
    card.append(el('div', { class: 'd-flex flex-wrap align-items-center justify-content-between gap-2' },
      el('h6', { class: 'mb-0', text: title }),
      el('div', { class: 'd-flex flex-wrap align-items-center gap-2' }, brilliantClash(r) ? el('span', { class: 'badge bg-warning text-dark', text: "Brilliant's own motion lighting is still on" }) : null, seg, toggle)));
    card.append(el('div', { class: 'small mt-1 ' + (r.preview === true ? '' : 'bl-muted'), text: r.preview === true ? (open ? 'Test mode: the light will NOT be switched. What it would do is only written to the Homebridge log and shown here, so you can check it first.' : 'Test mode: nothing is switched.') : 'Live: motion now switches this light.' }));
    const status = el('div', { class: 'small bl-muted mt-1', text: ruleStatusText(r) });
    ruleStatusEls.set(i, status);
    if (open || !/^Not running/.test(status.textContent)) card.append(status);
    const profiles = Array.isArray(r.profiles) ? r.profiles : [];
    if (!open) {
      for (let j = 0; j < profiles.length; j++) { const [a, b] = lineWords(r, profiles[j], j, sensors); card.append(el('div', { class: 'small mt-1' }, profiles.length > 1 ? el('span', { class: 'bl-muted', text: (j + 1) + '. ' }) : null, el('strong', { text: a }), b)); card.append(...lineFlags(i, j)); }
      if (profiles.length > 1) card.append(el('div', { class: 'small bl-muted mt-1', text: 'Checked top to bottom: the first line that matches wins. Press Edit / reorder to change the order.' }));
      const alsoNames = (Array.isArray(r.alsoLights) ? r.alsoLights : []).map((n) => { const f = findLight(String(n)); return f ? f.name : String(n); });
      if (alsoNames.length) card.append(el('div', { class: 'small mt-1', text: 'Also controls: ' + alsoNames.join(', ') + '.' }));
      card.append(el('div', { class: 'small mt-1', text: offWords(r) }));
      return card;
    }
    const lightSel = el('select', { class: 'form-select form-select-sm bl-auto', 'aria-label': 'Light' });
    if (!found) lightSel.append(el('option', { value: current, text: current ? current + ' (not found)' : 'Choose a light…' }));
    for (const l of lights) lightSel.append(el('option', { value: l.name, text: l.name }));
    lightSel.value = found ? found.name : current;
    lightSel.addEventListener('change', () => mutate((c) => edits.setRuleField(c, i, 'light', lightSel.value)));
    card.append(el('div', { class: 'mt-2' }, field('Which light?', lightSel)));
    // More lights that follow the same rule.
    const also = Array.isArray(r.alsoLights) ? r.alsoLights : [];
    const alsoBox = el('div', { class: 'mt-2' });
    const chips = el('div', { class: 'd-flex flex-wrap gap-1 mb-1' });
    for (const name of also) chips.append(el('span', { class: 'bl-chip' }, (findLight(String(name)) || { name }).name, el('button', { type: 'button', class: 'bl-chip-x', 'aria-label': 'Remove ' + ((findLight(String(name)) || { name }).name), text: '×', onclick: () => mutate((c) => edits.removeAlsoLight(c, i, name)) })));
    const alsoSel = el('select', { class: 'form-select form-select-sm bl-auto', 'aria-label': 'Add another light to this rule' }, el('option', { value: '', text: 'Add another light…' }));
    for (const l of lights) if (l.name !== key && !also.some((n) => String(n).trim().toLowerCase() === l.name.toLowerCase()) && !(rulesCfgRules().some((x, k) => k !== i && String(x.light).toLowerCase() === l.name.toLowerCase()))) alsoSel.append(el('option', { value: l.name, text: l.name }));
    alsoSel.addEventListener('change', () => { if (alsoSel.value) mutate((c) => edits.addAlsoLight(c, i, alsoSel.value)); });
    alsoBox.append(el('div', { class: 'small fw-semibold mb-1', text: 'Also apply these lines to' }), also.length ? chips : el('div', { class: 'small bl-muted mb-1', text: 'None. Lights added here get exactly the same lines, and each is switched on and off by itself.' }), alsoSel);
    card.append(alsoBox);
    // Turn on: one plain line per case.
    const vacancy = r.mode === 'vacancy';
    const who = el('select', { class: 'form-select form-select-sm bl-auto', 'aria-label': 'Who turns the light on?' }, el('option', { value: 'motion', text: 'Motion turns it on' }), el('option', { value: 'me', text: 'I turn it on myself; motion keeps it on' }));
    who.value = vacancy ? 'me' : 'motion';
    who.addEventListener('change', () => mutate((c) => edits.setRuleField(c, i, 'mode', who.value === 'me' ? 'vacancy' : 'auto')));
    card.append(el('div', { class: 'mt-2' }, field('Who turns the light on?', who)));
    // The light's motion sensors, once: lines use all of them unless a line says otherwise.
    const union = lightSensorList(profiles, sensors);
    const unionKeys = new Set(union.map((u) => u.key));
    const lightChips = el('div', { class: 'd-flex flex-wrap align-items-center gap-2 mb-2' }, el('span', { class: 'small fw-semibold', text: 'Motion sensors for this light (any one is enough)' }));
    for (const u of union) lightChips.append(el('span', { class: 'bl-chip' + (u.known ? '' : ' text-danger') }, u.label, el('button', { type: 'button', class: 'bl-chip-x', 'aria-label': 'Remove ' + u.label, text: '×', onclick: () => mutate((c) => { const n = edits.rulesCfg(c).rules[i].profiles.length; for (let jj = 0; jj < n; jj++) dropSensor(c, i, jj, u); }) })));
    const freeSensors = sensors.filter((sx) => !unionKeys.has('a' + sx.address));
    if (freeSensors.length) {
      const add = el('select', { class: 'form-select form-select-sm bl-auto', 'aria-label': 'Add a motion sensor' }, el('option', { value: '', text: 'Add a sensor…' }), ...freeSensors.map((sx) => el('option', { value: sx.name, text: sx.name })));
      add.addEventListener('change', () => { if (add.value) mutate((c) => {
        const ps = edits.rulesCfg(c).rules[i].profiles;
        const all = new Set(lightSensorList(ps, sensors).map((u) => u.key));
        let targets = ps.map((p, jj) => (sameSet(profileKeys(p, sensors), all) ? jj : -1)).filter((jj) => jj >= 0);
        if (!targets.length) targets = ps.map((p, jj) => jj);
        for (const jj of targets) edits.setProfileSensor(c, i, jj, add.value, true);
      }); });
      lightChips.append(add);
    }
    if (!sensors.length) lightChips.append(el('span', { class: 'small bl-muted', text: 'No sensors known yet: type their names in the rule, or add a motion input below.' }));
    card.append(lightChips);
    card.append(el('div', { class: 'fw-semibold mt-2', text: vacancy ? 'Keep it on while motion is seen' : 'Turn on when motion is seen' }));
    profiles.forEach((p, j) => card.append(lineBox(r, p, i, j, key, sensors, profiles.length, union)));
    card.append(el('button', { type: 'button', class: 'btn btn-secondary btn-sm m-0 mb-1', text: 'Add another line', onclick: () => mutate((c) => {
      const before = edits.rulesCfg(c).rules[i].profiles;
      const lastIsCatchAll = before.length > 0 && (before[before.length - 1].when || 'always') === 'always';
      edits.addProfile(c, i, before.length ? before.length - 1 : undefined);
      let at = edits.rulesCfg(c).rules[i].profiles.length - 1;
      edits.setProfileField(c, i, at, 'name', 'Another time');
      // A copy of an "any time" line would be covered by it: start the new line as an evening and night one to change.
      if (lastIsCatchAll) { edits.setProfileField(c, i, at, 'when', 'clock'); edits.setProfileField(c, i, at, 'from', '18:00'); edits.setProfileField(c, i, at, 'to', '06:00'); }
      // A line for "any time" has to stay last: it would otherwise catch everything before the new one is looked at.
      if (lastIsCatchAll && at > 0) { edits.moveProfile(c, i, at, -1); at -= 1; }
      edits.rulesCfg(c).rules[i].profiles[at].sensors = lightSensorList(edits.rulesCfg(c).rules[i].profiles, sensors).map((u) => u.name);
      editingLines.add(key + '#' + at);
    }) }));
    card.append(el('div', { class: 'small bl-muted mb-2', text: 'Checked in this order, top to bottom. The first line that matches is the one used; the lines below it are ignored for that motion. Put the most specific one first.' }));
    // Turn off.
    card.append(el('div', { class: 'fw-semibold mt-3', text: 'Turn off again' }));
    if (r.mode === 'onOnly') card.append(el('div', { class: 'small', text: offWords(r) }));
    else {
      const hold = el('input', { class: 'form-control form-control-sm bl-narrow', type: 'number', min: '0.5', max: '720', step: '0.5', 'aria-label': 'Minutes without movement before it turns off' });
      hold.value = String(ruleHold(r));
      card.append(el('div', { class: 'd-flex flex-wrap align-items-start gap-2' }, el('span', { class: 'pt-1', text: 'Turn it off after' }), checkedField('', hold, 'holdMinutes', (v) => mutate((c) => edits.setRuleField(c, i, 'holdMinutes', v))), el('span', { class: 'pt-1', text: 'minutes with no motion.' })));
    }
    if (r.mode !== 'onOnly') {
      const dimOn = el('input', { class: 'form-check-input', type: 'checkbox', id: 'bl-rule-dim-' + i });
      dimOn.checked = r.dimPercent !== undefined && r.dimPercent !== '';
      dimOn.addEventListener('change', () => mutate((c) => { edits.setRuleField(c, i, 'dimPercent', dimOn.checked ? 20 : ''); if (!dimOn.checked) edits.setRuleField(c, i, 'dimSeconds', ''); }));
      card.append(el('div', { class: 'form-check mt-2' }, dimOn, el('label', { class: 'form-check-label', for: 'bl-rule-dim-' + i, text: 'Dim the light first, as a warning, before it turns off' })));
      if (dimOn.checked) {
        const pct = el('input', { class: 'form-control form-control-sm bl-narrow', type: 'number', min: '1', max: '99', step: '1', 'aria-label': 'Dim to percent' });
        pct.value = String(r.dimPercent);
        const secs = el('input', { class: 'form-control form-control-sm bl-narrow', type: 'number', min: '5', max: '300', step: '5', 'aria-label': 'Seconds dimmed' });
        secs.value = String(r.dimSeconds === undefined || r.dimSeconds === '' ? 30 : r.dimSeconds);
        card.append(el('div', { class: 'd-flex flex-wrap align-items-start gap-2 mt-1 ms-4' }, el('span', { class: 'pt-1', text: 'Dim to' }), checkedField('', pct, 'dimPercent', (v) => mutate((c) => edits.setRuleField(c, i, 'dimPercent', v))), el('span', { class: 'pt-1', text: '% for' }), checkedField('', secs, 'dimSeconds', (v) => mutate((c) => edits.setRuleField(c, i, 'dimSeconds', v))), el('span', { class: 'pt-1', text: 'seconds. Motion during that time brings it back; if nobody moves, it turns off.' })));
      }
    }
    const activity = el('div', { class: 'mt-2' });
    showActivity(activity, r);
    ruleActivityEls.set(i, activity);
    card.append(activity);
    // Test this rule, as in Home: act as if motion was seen now. The plugin runs the rule as last saved.
    const testAddresses = [r.light, ...(Array.isArray(r.alsoLights) ? r.alsoLights : [])].map((n) => findLight(String(n === undefined ? '' : n))).filter(Boolean).map((l) => l.address);
    if (testAddresses.length && r.mode !== 'vacancy') {
      const testNote = el('span', { class: 'small bl-muted' });
      const testBtn = el('button', { type: 'button', class: 'btn btn-secondary btn-sm m-0', text: 'Test this rule' });
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        testNote.textContent = 'Sending…';
        const answer = await ask('/rules-test', { lights: [...new Set(testAddresses)] });
        testNote.textContent = answer.ok ? 'Sent. The light switches on in a moment; see the status line above.' : (answer.message || 'It could not be sent.');
        setTimeout(() => { testBtn.disabled = false; }, 4000);
      });
      card.append(el('div', { class: 'd-flex flex-wrap align-items-center gap-2 mt-3' }, testBtn, testNote));
      card.append(el('div', { class: 'small bl-muted mt-1', text: 'Switches the light on now, at the brightness of the line that fits this time and day, as if motion was seen. It really switches the light even in Test mode, and goes off by itself after the quiet time. It uses the rule as last saved.' }));
    }
    // More options, closed by default.
    const never = el('input', { class: 'form-check-input', type: 'checkbox', id: 'bl-rule-never-' + i });
    never.checked = r.mode === 'onOnly';
    never.addEventListener('change', () => mutate((c) => edits.setRuleField(c, i, 'mode', never.checked ? 'onOnly' : 'auto')));
    const manual = el('input', { class: 'form-check-input', type: 'checkbox', id: 'bl-rule-manual-' + i });
    manual.checked = r.offAfterManual === true;
    manual.addEventListener('change', () => mutate((c) => edits.setRuleField(c, i, 'offAfterManual', manual.checked)));
    const stay = el('input', { class: 'form-control form-control-sm bl-narrow', type: 'number', min: '0.5', max: '720', step: '0.5', 'aria-label': 'Minutes it stays off after I switch it off myself' });
    stay.value = r.stayOffMinutes === undefined ? '' : String(r.stayOffMinutes);
    const ramp = el('input', { class: 'form-control form-control-sm bl-narrow', type: 'number', min: '1', max: '60', step: '1', 'aria-label': 'Minutes to change gradually when the time line changes' });
    ramp.value = r.rampMinutes === undefined ? '' : String(r.rampMinutes);
    const rampHand = el('input', { class: 'form-check-input', type: 'checkbox', id: 'bl-rule-ramphand-' + i });
    rampHand.checked = r.rampHand === true;
    rampHand.disabled = r.rampMinutes === undefined || r.rampMinutes === '';
    rampHand.addEventListener('change', () => mutate((c) => edits.setRuleField(c, i, 'rampHand', rampHand.checked)));
    const handFollow = el('input', { class: 'form-check-input', type: 'checkbox', id: 'bl-rule-handfollow-' + i });
    handFollow.checked = r.handOnFollowsProfile === true;
    handFollow.addEventListener('change', () => mutate((c) => edits.setRuleField(c, i, 'handOnFollowsProfile', handFollow.checked)));
    const handPct = el('input', { class: 'form-control form-control-sm bl-narrow', type: 'number', min: '1', max: '100', step: '1', 'aria-label': 'Brightness in percent when I switch it on myself' });
    handPct.value = r.handOnPercent === undefined ? '' : String(r.handOnPercent);
    const brilliant = el('div');
    showBrilliant(brilliant, r);
    ruleBrilliantEls.set(i, brilliant);
    const moreOptions = el('details', { class: 'mt-3 border-top pt-2' },
      el('summary', { class: 'small', text: 'More options' }),
      vacancy ? null : el('div', { class: 'form-check mt-2 mb-2' }, never, el('label', { class: 'form-check-label small', for: 'bl-rule-never-' + i, text: 'Never turn this light off automatically' })),
      el('div', { class: 'form-check mb-2' }, manual, el('label', { class: 'form-check-label small', for: 'bl-rule-manual-' + i, text: 'Also turn it off after I switched it on myself (wall switch, Home app or Brilliant app). Otherwise a light you switched on yourself stays on.' })),
      vacancy ? null : el('div', { class: 'mb-2' },
        el('div', { class: 'd-flex flex-wrap align-items-start gap-2' }, el('span', { class: 'pt-1 small', text: 'After I switch it off myself, keep it off for' }), checkedField('', stay, 'stayOffMinutes', (v) => mutate((c) => edits.setRuleField(c, i, 'stayOffMinutes', v))), el('span', { class: 'pt-1 small', text: 'minutes, whatever the motion.' })),
        el('div', { class: 'small bl-muted', text: 'Counted from the moment you switch it off. Empty: it stays off until nobody has moved for the quiet time, and every motion starts that wait again.' })),
      vacancy ? null : el('div', { class: 'mb-2' },
        el('div', { class: 'd-flex flex-wrap align-items-start gap-2' }, el('span', { class: 'pt-1 small', text: 'When the time line changes, move a light that is on to the new brightness over' }), checkedField('', ramp, 'rampMinutes', (v) => mutate((c) => edits.setRuleField(c, i, 'rampMinutes', v))), el('span', { class: 'pt-1 small', text: 'minutes' })),
        el('div', { class: 'small bl-muted', text: 'For example 50 % until 18:00 and 70 % after: a light that is on at 18:00 brightens slowly instead of keeping 50 % until it goes off. 1 to 60; empty: off. It stops where the new line ends, a light switched on during the change starts part-way through it, and a level you set yourself (Home, the wall) is left alone, unless the box below is ticked. It follows the line for the sensor that last saw motion.' }),
        el('div', { class: 'form-check mt-1' }, rampHand, el('label', { class: 'form-check-label small', for: 'bl-rule-ramphand-' + i, text: 'Also when I set the level myself: the light moves to the new line from wherever it is' })),
        el('div', { class: 'small bl-muted', text: 'Needs a change time above. A level you set during a change stops that change; between changes it stays as you set it.' }),
        smoothingPanel(i)),
      vacancy ? null : el('div', { class: 'mb-2' },
        el('div', { class: 'small fw-bold', text: 'When I switch it on myself' }),
        el('div', { class: 'form-check mt-1' }, handFollow, el('label', { class: 'form-check-label small', for: 'bl-rule-handfollow-' + i, text: 'Use the brightness of the line that fits the time' })),
        el('div', { class: 'd-flex flex-wrap align-items-start gap-2 mt-1' }, el('span', { class: 'pt-1 small', text: 'Otherwise set it to' }), checkedField('', handPct, 'handOnPercent', (v) => mutate((c) => edits.setRuleField(c, i, 'handOnPercent', v))), el('span', { class: 'pt-1 small', text: '%' })),
        el('div', { class: 'small bl-muted', text: 'Wall switch, panel or the Home app\'s on/off: the light comes on at the level it last had, which may be one these rules gave it (such as a dim night level). This sets the level you want right after it comes on, so it steps there shortly after. Empty and unticked: nothing is changed. A level you pick with Home\'s brightness slider is left alone. Works only for a live rule, not in Test mode. With the box ticked, a line is picked by its time and days only (no sensor is involved), the first that fits.' })),
      brilliant,
      el('div', { class: 'd-flex flex-wrap gap-2 mt-2' },
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm m-0', text: 'Copy this light\'s rules to another light', onclick: () => mutate((c) => edits.duplicateRule(c, i)) }),
        el('button', { type: 'button', class: 'btn btn-elegant btn-sm m-0', text: 'Delete this rule', onclick: () => mutate((c) => edits.removeRule(c, i)) })));
    moreOptions.open = ruleOptionsOpen.has(i);
    moreOptions.addEventListener('toggle', () => { if (moreOptions.open) ruleOptionsOpen.add(i); else ruleOptionsOpen.delete(i); });
    card.append(moreOptions);
    return card;
  }
  // One line of a rule: the sentence with Change, up and down; Change opens the small form for that line.
  function lineBox(r, p, i, j, key, sensors, count, union) {
    const id = key + '#' + j;
    const editing = editingLines.has(id);
    const box = el('div', { class: 'border rounded p-2 mb-2' });
    const [a, b] = lineWords(r, p, j, sensors);
    const change = el('button', { type: 'button', class: 'btn btn-secondary btn-sm m-0', text: editing ? 'Done' : 'Edit', 'aria-expanded': editing ? 'true' : 'false', onclick: () => { if (editing) editingLines.delete(id); else editingLines.add(id); renderRules(); } });
    const move = (by, label, text) => el('button', { type: 'button', class: 'btn btn-secondary btn-sm m-0', 'aria-label': label + ': ' + a, text, onclick: () => mutate((c) => edits.moveProfile(c, i, j, by)) });
    box.append(el('div', {}, el('span', { class: 'badge bg-secondary me-1', text: j === 0 ? 'First' : 'Then' }), typeof p.name === 'string' && p.name.trim() ? el('span', { class: 'me-1', text: '\u201c' + p.name.trim() + '\u201d' }) : null, el('strong', { text: a }), b),
      el('div', { class: 'd-flex flex-wrap gap-1 mt-2' }, change, j > 0 ? move(-1, 'Move this line up', '↑ Move up') : null, j < count - 1 ? move(1, 'Move this line down', '↓ Move down') : null));
    box.append(...lineFlags(i, j));
    if (editing) box.append(lineForm(r, p, i, j, id, sensors, count, union));
    return box;
  }
  function lineForm(r, p, i, j, id, sensors, count, union) {
    const form = el('div', { class: 'border-top mt-2 pt-2' });
    // The line's name: shown in the log and in the Recent motion list ("line \"Night\"").
    const lineName = el('input', { type: 'text', class: 'form-control form-control-sm', style: 'max-width: 16rem', maxlength: '60', 'aria-label': 'Name of this line', value: typeof p.name === 'string' ? p.name : '' });
    lineName.addEventListener('change', () => mutate((c) => edits.setProfileField(c, i, j, 'name', lineName.value.trim())));
    lineName.setAttribute('placeholder', 'for example Evening');
    form.append(field('Name of this line (optional)', lineName));
    form.append(el('div', { class: 'small bl-muted mb-2', text: 'Shown on the card, in Recent motion and in the log. Empty: the line is shown by its time.' }));
    // Which of the light's sensors this line listens to.
    const lineKeys = profileKeys(p, sensors);
    const allKeys = new Set(union.map((u) => u.key));
    const isAll = sameSet(lineKeys, allKeys) && !someLines.has(id);
    const which = el('select', { class: 'form-select form-select-sm bl-auto', 'aria-label': 'Which motion sensors does this line use?' }, el('option', { value: 'all', text: "All of this light's motion sensors" }), el('option', { value: 'some', text: 'Only some of them' }));
    which.value = isAll ? 'all' : 'some';
    which.addEventListener('change', () => {
      if (which.value === 'some') { someLines.add(id); renderRules(); return; }
      someLines.delete(id);
      mutate((c) => { const line = edits.rulesCfg(c).rules[i].profiles[j]; line.sensors = union.map((u) => u.name); });
    });
    form.append(field('Which sensors?', which));
    if (!isAll) {
      const boxes = el('div', { class: 'mb-2' });
      for (const u of union) {
        const cb = el('input', { class: 'form-check-input', type: 'checkbox', id: 'bl-ls-' + id + '-' + u.key });
        cb.checked = lineKeys.has(u.key);
        cb.addEventListener('change', () => mutate((c) => { if (cb.checked) edits.setProfileSensor(c, i, j, u.name, true); else dropSensor(c, i, j, u); }));
        boxes.append(el('div', { class: 'form-check' }, cb, el('label', { class: 'form-check-label small', for: 'bl-ls-' + id + '-' + u.key, text: u.label })));
      }
      if (!lineKeys.size) boxes.append(el('div', { class: 'small text-danger', role: 'alert', text: 'Pick at least one sensor.' }));
      form.append(boxes);
    }
    const when = el('select', { class: 'form-select form-select-sm bl-auto', 'aria-label': 'When' });
    for (const [v, t] of [['always', 'At any time'], ['sun', 'At night (sunset to sunrise)'], ['day', 'In daylight (sunrise to sunset)'], ['clock', 'Between set times']]) when.append(el('option', { value: v, text: t }));
    when.value = p.when || 'always';
    when.addEventListener('change', () => mutate((c) => edits.setProfileField(c, i, j, 'when', when.value)));
    const fields = el('div', { class: 'd-flex flex-wrap align-items-start gap-3 mb-2' }, field('When?', when));
    const dayKey = Array.isArray(p.days) ? [...p.days].sort((a, b) => a - b).join(',') : '';
    const dayChoice = !dayKey || p.days.length >= 7 ? 'all' : dayKey === '1,2,3,4,5' ? 'weekdays' : dayKey === '0,6' ? 'weekends' : 'some';
    const dayMode = el('select', { class: 'form-select form-select-sm bl-auto', 'aria-label': 'On which days?' }, el('option', { value: 'all', text: 'Every day' }), el('option', { value: 'weekdays', text: 'Weekdays (Mon to Fri)' }), el('option', { value: 'weekends', text: 'Weekends (Sat and Sun)' }), el('option', { value: 'some', text: 'Pick the days' }));
    dayMode.value = dayChoice;
    dayMode.addEventListener('change', () => mutate((c) => edits.setProfileDays(c, i, j, dayMode.value === 'weekdays' ? [1, 2, 3, 4, 5] : dayMode.value === 'weekends' ? [0, 6] : dayMode.value === 'some' ? [1, 2, 3, 4, 5, 6] : [])));
    fields.append(field('On which days?', dayMode));
    if (dayChoice === 'some') {
      const row = el('div', { class: 'd-flex flex-wrap gap-2 w-100', role: 'group', 'aria-label': 'Days' });
      DAY_NAMES.forEach((name, d) => {
        const cb = el('input', { class: 'form-check-input', type: 'checkbox', id: 'bl-day-' + id + '-' + d });
        cb.checked = p.days.includes(d);
        cb.addEventListener('change', () => mutate((c) => edits.setProfileDay(c, i, j, d, cb.checked)));
        row.append(el('div', { class: 'form-check m-0 me-2' }, cb, el('label', { class: 'form-check-label small', for: 'bl-day-' + id + '-' + d, text: name })));
      });
      fields.append(row);
      fields.append(el('div', { class: 'form-text w-100', text: 'A time that carries over midnight counts for the day it started: Saturday 10 PM to 6 AM includes early Sunday morning.' }));
    }
    if ((p.when || 'always') === 'clock') {
      const from = el('input', { class: 'form-control form-control-sm bl-auto', type: 'time', 'aria-label': 'From' });
      from.value = p.from || '';
      const to = el('input', { class: 'form-control form-control-sm bl-auto', type: 'time', 'aria-label': 'Until' });
      to.value = p.to || '';
      fields.append(checkedField('From', from, 'from', (v) => mutate((c) => edits.setProfileField(c, i, j, 'from', v))), checkedField('Until', to, 'to', (v) => mutate((c) => edits.setProfileField(c, i, j, 'to', v))));
      fields.append(el('div', { class: 'form-text w-100', text: 'If the end is earlier than the start, it carries over midnight: 10 PM to 6 AM means from 10 PM tonight until 6 AM tomorrow.' }));
    }
    const bright = el('input', { class: 'form-control form-control-sm bl-narrow', type: 'number', min: '1', max: '100', step: '1', 'aria-label': 'How bright, in percent' });
    bright.value = String(p.brightness === undefined ? 100 : p.brightness);
    if (r.mode !== 'vacancy') fields.append(checkedField('How bright? (1 to 100 %)', bright, 'brightness', (v) => mutate((c) => edits.setProfileField(c, i, j, 'brightness', v))));
    form.append(fields);
    if (r.mode !== 'onOnly') {
      const own = el('input', { class: 'form-check-input', type: 'checkbox', id: 'bl-ph-own-' + id });
      own.checked = p.holdMinutes !== undefined;
      own.addEventListener('change', () => mutate((c) => edits.setProfileField(c, i, j, 'holdMinutes', own.checked ? String(ruleHold(r)) : '')));
      const row = el('div', { class: 'd-flex flex-wrap align-items-start gap-2 mb-2' }, el('div', { class: 'form-check' }, own, el('label', { class: 'form-check-label small', for: 'bl-ph-own-' + id, text: 'Use a different turn-off time for this line only' })));
      if (p.holdMinutes !== undefined) {
        const hold = el('input', { class: 'form-control form-control-sm bl-narrow', type: 'number', min: '0.5', max: '720', step: 'any', 'aria-label': 'Minutes without movement for this line' });
        hold.value = String(p.holdMinutes);
        row.append(checkedField('', hold, 'holdMinutes', (v) => mutate((c) => edits.setProfileField(c, i, j, 'holdMinutes', v))), el('span', { class: 'small pt-1', text: 'minutes' }));
      }
      form.append(row);
    }
    if (count > 1) form.append(el('button', { type: 'button', class: 'btn btn-elegant btn-sm m-0', text: 'Remove this line', onclick: () => { editingLines.delete(id); mutate((c) => edits.removeProfile(c, i, j)); } }));
    return form;
  }
  async function loadRules() {
    const answer = await ask('/rules');
    const before = rulesState ? JSON.stringify([rulesState.lights, rulesState.sensors]) : '';
    if (answer.ok) rulesState = answer.state;
    if (tab !== 'rules') return;
    // The lists the form offers are drawn again when they change (not while someone is typing in it); otherwise only the status lines follow the plugin.
    const after = rulesState ? JSON.stringify([rulesState.lights, rulesState.sensors]) : '';
    if (before !== after && !$('bl-rules-list').contains(document.activeElement)) renderRules();
    else updateRuleStatuses();
    renderBrilliantList();
    renderMotionList();
  }
  $('bl-rules-on').addEventListener('change', () => mutate((c) => edits.setRulesEnabled(c, $('bl-rules-on').checked)));
  $('bl-rules-add').addEventListener('click', () => mutate((c) => edits.addRule(c, '')));
  $('bl-rules-undo').addEventListener('click', () => void undoRules());
  setInterval(() => { if (tab === 'rules' && !document.hidden) loadRules().catch(() => {}); }, 5000);

  const TABS = ['setup', 'sensors', 'rules', 'details', 'settings'];
  const tabButton = (name) => $('tab' + name[0].toUpperCase() + name.slice(1));
  // While the Details or Rules tab is open, the panels are read again every few seconds (a quick read of the panels only, by the plugin)
  // so what was changed in the Brilliant app shows without pressing "Read again". The switches are read over Bluetooth, which is slow: those stay as they are.
  let panelsTimer = null;
  function refreshPanelsSoon() {
    if (panelsTimer) return;
    panelsTimer = setTimeout(async () => {
      panelsTimer = null;
      if (tab !== 'details' && tab !== 'rules') return;
      if (document.hidden) return refreshPanelsSoon(); // a hidden page waits; the timer goes on
      if (!detailsBusy && !selfBusy && !tuningBusy) {
        try {
          const sent = await ask('/details-request', { action: 'panels' });
          if (sent.ok) {
            await sleep(3000);
            if (tab === 'details') await loadDetails();
            else if (tab === 'rules') await loadRules();
          }
        } catch {
          // the next round tries again
        }
      }
      if (tab === 'details' || tab === 'rules') refreshPanelsSoon();
    }, 8000);
  }
  function showTab(which) {
    tab = which;
    for (const name of TABS) {
      const b = tabButton(name);
      b.classList.toggle('active', which === name);
      b.setAttribute('aria-selected', String(which === name));
      b.tabIndex = which === name ? 0 : -1; // arrow keys move between the tabs
    }
    $('bl-setup').classList.toggle('d-none', which !== 'setup');
    $('bl-sensors').classList.toggle('d-none', which !== 'sensors');
    $('bl-details').classList.toggle('d-none', which !== 'details');
    $('bl-rules').classList.toggle('d-none', which !== 'rules');
    if (which === 'rules') { loadRules().then(renderRules); refreshPanelsSoon(); }
    if (which === 'sensors') { loadLimits(); loadDetails().then(() => loadTuning()); }
    $('bl-tuning').classList.toggle('d-none', which !== 'sensors');
    $('bl-panelself').classList.toggle('d-none', which !== 'sensors');
    if (which === 'details') { loadDetails(); refreshPanelsSoon(); }
    if (which === 'settings') homebridge.showSchemaForm();
    else homebridge.hideSchemaForm();
  }
  $('bl-tabs').addEventListener('keydown', (e) => {
    const i = TABS.indexOf(tab);
    const to = { ArrowRight: (i + 1) % TABS.length, ArrowLeft: (i + TABS.length - 1) % TABS.length, Home: 0, End: TABS.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    showTab(TABS[to]);
    tabButton(TABS[to]).focus();
  });
  $('tabSetup').addEventListener('click', () => showTab('setup'));
  $('tabSensors').addEventListener('click', () => showTab('sensors'));
  $('tabRules').addEventListener('click', () => showTab('rules'));
  $('tabDetails').addEventListener('click', () => showTab('details'));
  $('tabSettings').addEventListener('click', () => showTab('settings'));
  // Applied again when Homebridge reports the page ready (harmless if it already took effect).
  homebridge.addEventListener('ready', () => showTab(tab));
  // The Setup tab's badges follow the panels: a restarted agent (it takes ~25 s to listen after an
  // install or a panel reboot) or a changed Root SSH shows up within 10 s, without reloading. Only while
  // the tab is showing, no panel is being set up, and nothing in the panel list has the keyboard.
  setInterval(() => {
    try {
      if (tab !== 'setup' || document.hidden || [...rows.values()].some((x) => x.busy)) return;
      if ($('bl-panels').contains(document.activeElement)) return;
      refresh(true).catch(() => {});
    } catch {
      // a failed check leaves the badges as they are; the next one tries again
    }
  }, 10000);
  // Already set up (the switches or a panel on): open on Settings; otherwise on Setup.
  showTab((config.mesh && config.mesh.enabled) || (config.panels && config.panels.enabled) ? 'settings' : 'setup');
  renderPanels();
  renderSwitches();
  homebridge.hideSpinner();
  await refresh();
})();
