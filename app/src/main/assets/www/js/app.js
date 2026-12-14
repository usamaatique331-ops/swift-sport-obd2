/* UI + app logic */
(function () {
  const { METRICS, PIDS, ElmClient, DemoTransport, AndroidTransport, sleep, convert } = OBD;
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const hasAndroid = typeof window.Android !== 'undefined';

  /* ----------------------------------------------------------------- persistence */
  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } };
  const S = Object.assign({ imperial: false, lastBt: null, wifiHost: '192.168.0.10', wifiPort: 35000 }, load('sso.settings', {}));
  let custom = load('sso.custom', []);
  const saveSettings = () => save('sso.settings', S);

  /* ----------------------------------------------------------------- state */
  const st = {
    screen: 'dash', connected: false, kind: null, elm: null, transport: null,
    raw: {}, custom: {}, status: null, info: null, codes: null, freeze: null, polling: 0, fails: 0, lostShown: false,
  };
  let android = null;
  let busChain = Promise.resolve();
  const bus = (fn) => { const p = busChain.then(fn, fn); busChain = p.catch(() => {}); return p; };

  /* ----------------------------------------------------------------- metrics */
  function metricValue(key) {
    const m = METRICS[key];
    if (!m || m.unsupported) return null;
    const g = (pid) => (st.raw[pid] ? st.raw[pid].v : null);
    if (key === 'boost') { const map = g('0B'); if (map == null) return null; const baro = g('33'); return map - (baro == null ? 101 : baro); }
    if (key === 'afr' || key === 'lambda') {
      let lam = g('24');
      if (lam == null && g('44') != null && g('44') > 0) lam = 1 / g('44');
      if (lam == null) return null;
      return key === 'afr' ? lam * OBD.AFR_STOICH : lam;
    }
    for (const pid of m.pids) { const v = g(pid); if (v != null) return v; }
    return null;
  }
  function metricSupported(key) {
    const m = METRICS[key];
    if (!m || m.unsupported) return false;
    if (!st.elm) return false;
    if (key === 'boost') return st.elm.supported.has('0B');
    return m.pids.some((p) => st.elm.supported.has(p));
  }
  function dpFor(m) {
    if (S.imperial) { if (m.unit === 'gs') return 2; if (['kPa', 'kPaG', 'Lh'].includes(m.unit)) return 1; }
    else if (m.unit === 'kPaG') return 2;
    return m.dp || 0;
  }
  function fmt(key, v) {
    const m = METRICS[key];
    if (key === 'runtime') { const s = Math.round(v); return { t: Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'), u: 'min' }; }
    const c = convert(m.unit, v, S.imperial);
    return { t: c.v.toFixed(dpFor(m)), u: c.u };
  }

  /* ----------------------------------------------------------------- screens */
  const LISTS = {
    dash: ['boost', 'ect', 'oil', 'load', 'throttle', 'vbat', 'iat', 'fuellevel'],
    engine: ['rpm', 'load', 'throttle', 'ect', 'oil', 'iat', 'amb', 'maf', 'map', 'baro', 'boost', 'timing', 'knock', 'vbat', 'runtime'],
    fuel: ['afr', 'lambda', 'stft1', 'ltft1', 'stft2', 'ltft2', 'o2_b1s1', 'o2_b1s2', 'o2_b2s1', 'o2_b2s2', 'fuelrail', 'fuellevel', 'fuelrate', 'egr_cmd', 'egr_err', 'cat_b1s1', 'cat_b1s2', 'cat_b2s1', 'cat_b2s2'],
    vehicle: ['speed', 'dist_clr', 'dist_mil', 'warmups'],
    chassis: ['wheel_fl', 'wheel_fr', 'wheel_rl', 'wheel_rr', 'brakep', 'srs', 'transtemp', 'gear', 'tcc', 'hvsoc', 'hvcells', 'tpms'],
  };
  const SCREENS = [
    ['dash', 'Dash', '<circle cx="12" cy="13" r="8"/><path d="M12 13l4-4M6 18h12"/>'],
    ['engine', 'Engine', '<rect x="5" y="8" width="14" height="10" rx="2"/><path d="M2 11v4M22 11v4M9 8V5h6v3"/>'],
    ['fuel', 'Fuel/Emis.', '<path d="M12 3s6 7 6 11a6 6 0 0 1-12 0c0-4 6-11 6-11z"/>'],
    ['diag', 'Diagnose', '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/>'],
    ['vehicle', 'Vehicle', '<path d="M3 16l2-7h14l2 7v3H3z"/><circle cx="7.5" cy="16.5" r="1.4"/><circle cx="16.5" cy="16.5" r="1.4"/>'],
    ['settings', 'Settings', '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>'],
  ];

  function tile(key) {
    const m = METRICS[key];
    return `<div class="tile" data-m="${key}"><div class="t-label">${esc(m.label)}</div>` +
      `<div class="t-val"><span class="v">--</span><span class="u"></span></div>` +
      (m.min !== undefined ? `<div class="bar${m.center ? ' ctr' : ''}"><i></i></div>` : '') +
      `<div class="t-note"></div></div>`;
  }
  const tiles = (keys) => `<div class="grid">${keys.map(tile).join('')}</div>`;

  /* SVG ring gauge, 270 degree sweep */
  const GC = 2 * Math.PI * 80, GA = GC * 0.75;
  function gauge(id, label, redFrac) {
    return `<div class="gcard"><svg class="gauge" viewBox="0 0 200 200" data-g="${id}">
      <defs><linearGradient id="gg" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#2b7bff"/><stop offset="1" stop-color="#7fb0ff"/></linearGradient></defs>
      <g transform="rotate(135 100 100)" fill="none" stroke-width="13" stroke-linecap="round">
        <circle class="trk" cx="100" cy="100" r="80" stroke-dasharray="${GA} ${GC}"/>
        ${redFrac ? `<circle class="red" cx="100" cy="100" r="80" stroke-dasharray="${GA * (1 - redFrac)} ${GC}" stroke-dashoffset="${-GA * redFrac}"/>` : ''}
        <circle class="val" cx="100" cy="100" r="80" stroke-dasharray="0 ${GC}"/>
      </g>
      <text class="g-val" x="100" y="108" text-anchor="middle">--</text>
      <text class="g-unit" x="100" y="128" text-anchor="middle"></text>
      <text class="g-lab" x="100" y="170" text-anchor="middle">${label}</text></svg></div>`;
  }

  function buildScreen() {
    const main = $('#main');
    const sc = st.screen;
    let h = '';
    if (sc === 'dash') {
      h = `<div class="hero">${gauge('rpm', 'ENGINE RPM', 6500 / 8000)}${gauge('speed', 'SPEED', 0)}</div><h2 class="sec">Live vitals</h2>${tiles(LISTS.dash)}`;
    } else if (sc === 'engine') {
      h = `<h2 class="sec">Engine</h2>${tiles(LISTS.engine)}`;
    } else if (sc === 'fuel') {
      h = `<h2 class="sec">Fuel, air &amp; emissions</h2>${tiles(LISTS.fuel)}`;
    } else if (sc === 'diag') {
      h = diagHtml();
    } else if (sc === 'vehicle') {
      h = vehicleHtml();
    } else if (sc === 'settings') {
      h = settingsHtml();
    }
    main.innerHTML = h;
    main.scrollTop = 0;
    if (sc === 'diag') bindDiag(); else if (sc === 'settings') bindSettings(); else if (sc === 'vehicle') bindVehicle();
    renderValues();
  }

  /* ----------------------------------------------------------------- live rendering */
  let raf = 0;
  const scheduleRender = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; renderValues(); }); };

  function setGauge(id, frac, text, unit) {
    const svg = $(`svg[data-g="${id}"]`);
    if (!svg) return;
    const f = Math.max(0, Math.min(1, frac || 0));
    $('.val', svg).setAttribute('stroke-dasharray', `${(GA * f).toFixed(1)} ${GC}`);
    $('.g-val', svg).textContent = text;
    $('.g-unit', svg).textContent = unit;
  }

  function renderValues() {
    // gauges
    if (st.screen === 'dash') {
      const rpm = metricValue('rpm'), spd = metricValue('speed');
      setGauge('rpm', rpm == null ? 0 : rpm / 8000, rpm == null ? '--' : Math.round(rpm), 'RPM');
      if (spd == null) setGauge('speed', 0, '--', S.imperial ? 'MPH' : 'KM/H');
      else { const c = convert('kmh', spd, S.imperial); setGauge('speed', spd / 220, Math.round(c.v), c.u.toUpperCase()); }
    }
    // tiles
    $$('.tile[data-m]').forEach((el) => {
      const key = el.dataset.m, m = METRICS[key];
      const v = st.connected ? metricValue(key) : null;
      const vEl = $('.v', el), uEl = $('.u', el), note = $('.t-note', el), bar = $('.bar i', el);
      el.classList.remove('warn', 'bad');
      const na = m.unsupported || (st.connected && st.elm && !metricSupported(key));
      el.classList.toggle('na', !!na);
      if (na) {
        vEl.textContent = 'N/A'; uEl.textContent = '';
        note.textContent = m.unsupported ? (m.note || 'Not exposed by generic OBD-II - needs a Suzuki-specific PID (Settings > Custom PIDs)') : 'Not reported by this ECU';
        if (bar) bar.style.width = '0';
        return;
      }
      note.textContent = m.note && v != null ? '' : '';
      if (v == null) { vEl.textContent = '--'; uEl.textContent = ''; if (bar) bar.style.width = '0'; return; }
      const f = fmt(key, v);
      vEl.textContent = f.t; uEl.textContent = f.u;
      if (m.warnHi !== undefined && v >= m.warnHi) el.classList.add('warn');
      if (m.warnLo !== undefined && v <= m.warnLo) el.classList.add('warn');
      if (bar && m.min !== undefined) {
        const frac = (v - m.min) / (m.max - m.min);
        if (m.center) { const c = Math.max(-0.5, Math.min(0.5, frac - 0.5)); bar.style.left = (c < 0 ? 50 + c * 100 : 50) + '%'; bar.style.width = Math.abs(c) * 100 + '%'; }
        else { bar.style.left = '0'; bar.style.width = Math.max(0, Math.min(1, frac)) * 100 + '%'; }
      }
    });
    // custom sensors
    $$('.tile[data-c]').forEach((el) => {
      const c = custom[+el.dataset.c]; if (!c) return;
      const r = st.custom[el.dataset.c];
      $('.v', el).textContent = r == null || r.v == null || Number.isNaN(r.v) ? '--' : (Math.abs(r.v) >= 100 ? r.v.toFixed(0) : r.v.toFixed(2).replace(/\.?0+$/, ''));
      $('.u', el).textContent = c.unit || '';
    });
    // header
    const vb = metricValue('vbat');
    const vc = $('#vchip');
    vc.classList.toggle('hide', !(st.connected && vb != null));
    if (vb != null) { vc.textContent = vb.toFixed(1) + ' V'; vc.style.color = vb < 11.8 ? 'var(--bad)' : vb > 13.2 ? 'var(--ok)' : 'var(--txt)'; }
    const mil = $('#mil'), s = st.status;
    mil.className = 'chip mil' + (s ? (s.mil ? ' on' : ' ok') : '');
    $('span', mil).textContent = s ? (s.mil ? 'CHECK ' + s.count : 'OK') : '--';
    const conn = $('#conn');
    conn.className = 'chip conn ' + (st.connected ? (st.kind === 'demo' ? 'demo' : 'on') : 'off');
    conn.textContent = st.connected ? (st.kind === 'demo' ? 'Demo' : 'Live') : 'Offline';
  }

  /* ----------------------------------------------------------------- polling */
  const SLOW = new Set(['05', '0F', '46', '5C', '33', '1F', '2F', '31', '21', '30', '5E', '2C', '2D', '3C', '3D', '3E', '3F', '42', '22', '23', '0A', '43', '49']);
  function neededPids() {
    const keys = (st.screen === 'dash' ? ['rpm', 'speed'].concat(LISTS.dash) : LISTS[st.screen] ? LISTS[st.screen].slice() : []).concat(['vbat']);
    if (st.screen === 'vehicle') keys.push('runtime');
    const out = [];
    keys.forEach((k) => {
      const m = METRICS[k]; if (!m || m.unsupported) return;
      const pids = (k === 'fuelrail' || k === 'afr' || k === 'lambda' || !m.derived) ? m.pids.filter((p) => st.elm.supported.has(p)).slice(0, 1) : m.pids.filter((p) => st.elm.supported.has(p));
      pids.forEach((p) => { if (!out.includes(p)) out.push(p); });
    });
    return out;
  }

  async function pollLoop(token) {
    let tick = 0, lastStatus = 0;
    while (st.connected && token === st.polling) {
      try {
        const pids = neededPids().filter((p) => !SLOW.has(p) || tick % 5 === 0 || !st.raw[p]);
        for (const pid of pids) {
          if (!st.connected || token !== st.polling) return;
          const v = await bus(() => st.elm.readPid(pid));
          st.raw[pid] = { v, ts: Date.now() };
          st.fails = 0;
          scheduleRender();
        }
        if (st.screen === 'vehicle' && tick % 3 === 0) {
          for (let i = 0; i < custom.length; i++) {
            if (!custom[i].on) continue;
            let v = null; try { v = await bus(() => st.elm.readCustom(custom[i])); } catch (e) { if (!st.connected) return; }
            st.custom[i] = { v };
            scheduleRender();
          }
        }
        if (Date.now() - lastStatus > 8000) {
          lastStatus = Date.now();
          const s = await bus(() => st.elm.readStatus());
          if (s) { st.status = s; scheduleRender(); }
        }
        if (!pids.length) await sleep(250);
        tick++;
      } catch (e) {
        st.fails++;
        if (st.fails >= 3) { connectionLost(e); return; }
        await sleep(300);
      }
    }
  }
  function startPolling() { st.polling++; pollLoop(st.polling); }

  /* ----------------------------------------------------------------- connection */
  function setBanner(html) { const b = $('#banner'); if (!html) { b.classList.add('hide'); return; } b.innerHTML = html; b.classList.remove('hide'); }
  function connectionLost() {
    if (!st.connected) return;
    st.connected = false; st.polling++;
    try { st.transport && st.transport.close(); } catch (e) { /* ignore */ }
    setBanner('Connection to the adapter was lost. <button id="re">Reconnect</button>');
    $('#re').onclick = () => showConnect();
    renderValues();
  }

  function sheetStatus(msg, err) {
    const el = $('#cmsg'); if (!el) return;
    el.innerHTML = err ? `<div class="err">${esc(msg)}</div>` : `<div class="note"><span class="spin"></span>${esc(msg)}</div>`;
  }

  async function connect(kind, arg) {
    if (st.connected) disconnect(true);
    sheetStatus(kind === 'demo' ? 'Starting demo ECU' : 'Opening link to adapter');
    let tr;
    try {
      if (kind === 'demo') { tr = new DemoTransport(); await tr.connect(); }
      else {
        if (!hasAndroid) throw new Error('Bluetooth / Wi-Fi adapters are only available in the Android app. Use Demo mode here.');
        tr = android;
        if (kind === 'bt') { await tr.connectBt(arg); S.lastBt = arg; }
        else { await tr.connectWifi(arg.host, arg.port); S.wifiHost = arg.host; S.wifiPort = arg.port; }
        saveSettings();
      }
      const elm = new ElmClient(tr);
      await elm.init((m) => sheetStatus(m));
      Object.assign(st, { connected: true, kind, elm, transport: tr, raw: {}, custom: {}, status: null, info: null, codes: null, freeze: null, fails: 0 });
      setBanner('');
      hideSheet();
      buildScreen();
      startPolling();
      loadStaticInfo();
    } catch (e) {
      try { tr && tr.close && tr.close(); } catch (x) { /* ignore */ }
      sheetStatus(e.message || String(e), true);
    }
  }
  function disconnect(silent) {
    st.connected = false; st.polling++;
    try { st.transport && st.transport.close(); } catch (e) { /* ignore */ }
    st.elm = null;
    if (!silent) { renderValues(); buildScreen(); }
  }
  async function loadStaticInfo() {
    try {
      const info = await bus(() => st.elm.readVehicleInfo());
      st.info = info;
      const s = await bus(() => st.elm.readStatus()); if (s) st.status = s;
      if (st.screen === 'vehicle') buildScreen(); else scheduleRender();
    } catch (e) { /* non-fatal */ }
  }

  /* ----------------------------------------------------------------- connect sheet */
  function showConnect() {
    const sh = $('#sheet');
    sh.classList.remove('hide');
    sh.innerHTML = `<img class="biglogo" src="img/logo.svg" alt="Swift Sport">
      <div class="note" style="margin-bottom:16px">OBD-II live data &amp; diagnostics</div>
      <div class="panel">
        <h2 class="sec">Bluetooth adapter</h2>
        <button class="btn pri" id="bt" style="width:100%">Choose paired ELM327 adapter</button>
        <div id="devs"></div>
        <h2 class="sec">Wi-Fi adapter</h2>
        <div class="row"><input id="wh" value="${esc(S.wifiHost)}" placeholder="192.168.0.10" inputmode="decimal"><input id="wp" value="${S.wifiPort}" style="width:110px" inputmode="numeric"></div>
        <button class="btn blue" id="wf" style="width:100%;margin-top:8px">Connect over Wi-Fi</button>
        <h2 class="sec">No car handy?</h2>
        <button class="btn" id="demo" style="width:100%">Try demo mode</button>
        <div id="cmsg" style="min-height:48px;margin-top:14px"></div>
        <p class="note">Bluetooth: pair the adapter first in Android settings (PIN usually 1234 or 0000). Wi-Fi: join the adapter's own Wi-Fi network first. Switch the ignition on before connecting.</p>
        ${st.connected ? '<button class="btn" id="close" style="width:100%;margin-top:10px">Close</button>' : ''}
      </div>`;
    $('#demo').onclick = () => connect('demo');
    $('#wf').onclick = () => connect('wifi', { host: $('#wh').value.trim(), port: parseInt($('#wp').value, 10) || 35000 });
    $('#bt').onclick = listBt;
    const cl = $('#close'); if (cl) cl.onclick = hideSheet;
    if (S.lastBt && hasAndroid && !st.connected) {
      $('#devs').innerHTML = `<button class="dev" id="last"><span>Reconnect last adapter<br><small>${esc(S.lastBt)}</small></span><b>&rsaquo;</b></button>`;
      $('#last').onclick = () => connect('bt', S.lastBt);
    }
  }
  function hideSheet() { $('#sheet').classList.add('hide'); }

  function listBt() {
    if (!hasAndroid) return sheetStatus('Bluetooth is only available in the Android app. Use Demo mode here.', true);
    const r = JSON.parse(android_listPaired());
    if (!r.ok) {
      if (r.error === 'permission') { android.onPerm = (g) => { if (g) listBt(); else sheetStatus('Bluetooth permission was denied. Enable "Nearby devices" for this app in Android settings.', true); }; window.Android.requestBtPermission(); return; }
      return sheetStatus(r.error === 'off' ? 'Bluetooth is turned off. Turn it on and try again.' : r.error === 'nobt' ? 'This device has no Bluetooth.' : 'Bluetooth error: ' + r.error, true);
    }
    if (!r.devices.length) return sheetStatus('No paired devices. Pair your OBD adapter in Android Bluetooth settings first.', true);
    $('#cmsg').innerHTML = '';
    $('#devs').innerHTML = r.devices.map((d, i) => `<button class="dev" data-i="${i}"><span>${esc(d.name)}<br><small>${esc(d.address)}</small></span><b>&rsaquo;</b></button>`).join('');
    $$('#devs .dev').forEach((b) => { b.onclick = () => connect('bt', r.devices[+b.dataset.i].address); });
  }
  const android_listPaired = () => window.Android.listPaired();

  /* ----------------------------------------------------------------- Diagnose screen */
  function diagHtml() {
    return `<div id="milbig"></div>
      <div class="row wrap" style="margin:12px 0"><button class="btn blue" id="dread">Read codes</button><button class="btn" id="dclear">Clear codes</button><button class="btn" id="dshare">Share report</button></div>
      <div id="dmsg" class="note"></div>
      <h2 class="sec">Trouble codes</h2><div id="dlist"><div class="note">Tap "Read codes" to scan stored, pending and permanent codes.</div></div>
      <h2 class="sec">Freeze frame</h2><div id="dfreeze"><div class="note">Snapshot of engine data when the first fault was logged.</div></div>
      <h2 class="sec">Emissions readiness monitors</h2><div id="dmon"></div>`;
  }
  function renderDiag() {
    const s = st.status;
    const big = $('#milbig'); if (!big) return;
    const icon = '<svg viewBox="0 0 24 24"><path d="M3 10h2l1-3h6v2h3V7h2v3h2v6h-2l-1 2H9l-2-2H3z"/></svg>';
    big.className = 'milbig ' + (s ? (s.mil ? 'on' : 'ok') : '');
    big.innerHTML = icon + `<div><b>${!s ? 'Check engine light: unknown' : s.mil ? 'Check engine light is ON' : 'Check engine light is off'}</b><small>${!s ? 'Connect to the car to read status.' : s.count + ' stored code' + (s.count === 1 ? '' : 's') + ' reported by the ECU'}</small></div>`;
    if (st.codes) {
      const all = [].concat(st.codes.stored.map((c) => [c, 'stored']), st.codes.pending.map((c) => [c, 'pending']), st.codes.permanent.map((c) => [c, 'permanent']));
      $('#dlist').innerHTML = all.length ? all.map(([c, t]) => `<div class="dtc"><div class="code">${c}</div><div class="d">${esc(OBD.dtcDescription(c))}<span class="tag ${t}">${t}</span></div></div>`).join('')
        : '<div class="card note">No trouble codes found.</div>';
    }
    if (st.freeze) {
      const f = st.freeze;
      const rows = Object.keys(f.values).map((k) => { const x = fmt(k, f.values[k]); return `<dt>${esc(METRICS[k] ? METRICS[k].label : k)}</dt><dd>${x.t} ${esc(x.u)}</dd>`; }).join('');
      $('#dfreeze').innerHTML = `<div class="card">${f.dtc ? `<div style="margin-bottom:10px"><b>${f.dtc}</b> <span class="note">${esc(OBD.dtcDescription(f.dtc))}</span></div>` : ''}<dl class="kv">${rows}</dl></div>`;
    } else if (st.codes) $('#dfreeze').innerHTML = '<div class="card note">No freeze frame stored.</div>';
    $('#dmon').innerHTML = s ? `<div class="mon">${s.monitors.map((m) => `<div><span>${m.name}</span><span class="pill ${!m.avail ? 'na' : m.ready ? 'ready' : 'no'}">${!m.avail ? 'N/A' : m.ready ? 'Ready' : 'Not ready'}</span></div>`).join('')}</div>` : '<div class="note">Not read yet.</div>';
  }
  function bindDiag() {
    renderDiag();
    $('#dread').onclick = readAllCodes;
    $('#dclear').onclick = () => {
      if (!st.connected) return toast('Connect to a vehicle first');
      modal('Clear trouble codes?', 'This erases stored codes <b>and the freeze frame</b>, switches the check-engine light off and <b>resets the readiness monitors</b>. If the fault is still present it will come back. Only clear codes you have written down or understood.', [
        { label: 'Cancel' }, { label: 'Clear codes', cls: 'pri', fn: async () => {
          try { await bus(() => st.elm.clearDtcs()); await readAllCodes(); } catch (e) { toast('Clear failed: ' + e.message); }
        } }]);
    };
    $('#dshare').onclick = shareReport;
  }
  async function readAllCodes() {
    if (!st.connected) return toast('Connect to a vehicle first');
    const msg = $('#dmsg'); msg.innerHTML = '<span class="spin"></span>Reading codes...';
    try {
      const stored = await bus(() => st.elm.readDtcs('03'));
      const pending = await bus(() => st.elm.readDtcs('07')).catch(() => []);
      const permanent = await bus(() => st.elm.readDtcs('0A')).catch(() => []);
      st.codes = { stored, pending, permanent, at: new Date() };
      st.freeze = await bus(() => st.elm.readFreezeFrame()).catch(() => null);
      const s = await bus(() => st.elm.readStatus()); if (s) st.status = s;
      msg.textContent = 'Read at ' + st.codes.at.toLocaleTimeString();
    } catch (e) { msg.textContent = 'Could not read codes: ' + e.message; }
    if (st.screen === 'diag') renderDiag();
    scheduleRender();
  }
  function shareReport() {
    const L = ['Swift Sport OBD report', new Date().toLocaleString(), ''];
    if (st.info) { L.push('VIN: ' + (st.info.vin || '-'), 'ECU: ' + (st.info.ecuName || '-'), 'Calibration ID: ' + (st.info.calId || '-'), ''); }
    if (st.status) L.push('MIL: ' + (st.status.mil ? 'ON' : 'off') + ', stored codes: ' + st.status.count);
    if (st.codes) ['stored', 'pending', 'permanent'].forEach((t) => st.codes[t].forEach((c) => L.push(`${c} (${t}) - ${OBD.dtcDescription(c)}`)));
    if (st.freeze) { L.push('', 'Freeze frame' + (st.freeze.dtc ? ' (' + st.freeze.dtc + ')' : '') + ':'); Object.keys(st.freeze.values).forEach((k) => { const x = fmt(k, st.freeze.values[k]); L.push(' ' + METRICS[k].label + ': ' + x.t + ' ' + x.u); }); }
    if (st.status) { L.push('', 'Readiness:'); st.status.monitors.forEach((m) => L.push(' ' + m.name + ': ' + (!m.avail ? 'n/a' : m.ready ? 'ready' : 'not ready'))); }
    const text = L.join('\n');
    if (hasAndroid) window.Android.share(text); else if (navigator.clipboard) { navigator.clipboard.writeText(text); toast('Report copied'); }
  }

  /* ----------------------------------------------------------------- Vehicle screen */
  function vehicleHtml() {
    const i = st.info || {};
    return `<h2 class="sec">Identification</h2><div class="card">
        <div class="note">VIN</div><div class="vin">${esc(i.vin || '-----------------')}</div>
        <dl class="kv" style="margin-top:12px"><dt>ECU name</dt><dd>${esc(i.ecuName || '-')}</dd><dt>Calibration ID</dt><dd>${esc(i.calId || '-')}</dd>
        <dt>Protocol</dt><dd>${st.elm ? 'ISO ' + ({ 6: '15765-4 CAN 11bit/500k', 7: '15765-4 CAN 29bit/500k', 8: '15765-4 CAN 11bit/250k', 9: '15765-4 CAN 29bit/250k', 3: '9141-2', 4: '14230-4 KWP (5 baud)', 5: '14230-4 KWP (fast)', 2: 'SAE J1850 VPW', 1: 'SAE J1850 PWM' }[st.elm.protocol] || st.elm.protocol) : '-'}</dd>
        <dt>Adapter</dt><dd>${esc(st.elm ? st.elm.version : '-')}</dd>
        <dt>Sensors reported</dt><dd>${st.elm ? st.elm.supported.size + ' standard PIDs' : '-'}</dd></dl></div>
      <h2 class="sec">Trip &amp; service counters</h2>${tiles(LISTS.vehicle)}
      <h2 class="sec">Chassis, safety &amp; drivetrain</h2>
      <p class="note" style="margin:0 2px 10px">ABS wheel speeds, brake pressure, airbag/SRS, transmission and TPMS live on separate modules and use Suzuki-specific requests, not the standard OBD-II set. They stay N/A until you add them as custom PIDs.</p>
      ${tiles(LISTS.chassis)}
      <h2 class="sec">Custom sensors</h2><div class="grid" id="ctiles">${custom.filter((c) => c.on).map((c) => `<div class="tile" data-c="${custom.indexOf(c)}"><div class="t-label">${esc(c.name)}</div><div class="t-val"><span class="v">--</span><span class="u"></span></div></div>`).join('') || '<div class="note" style="grid-column:1/-1">None enabled. Add some in Settings.</div>'}</div>`;
  }
  function bindVehicle() { /* static */ }

  /* ----------------------------------------------------------------- Settings screen */
  function settingsHtml() {
    return `<h2 class="sec">Connection</h2><div class="card"><div class="row wrap">
        <button class="btn blue" id="sconn">${st.connected ? 'Switch adapter' : 'Connect'}</button>
        ${st.connected ? '<button class="btn" id="sdis">Disconnect</button>' : ''}</div></div>
      <h2 class="sec">Units</h2><div class="seg" id="units"><button data-u="m" class="${S.imperial ? '' : 'act'}">Metric</button><button data-u="i" class="${S.imperial ? 'act' : ''}">Imperial</button></div>
      <h2 class="sec">Custom PIDs</h2>
      <p class="note" style="margin:0 2px 10px">Read manufacturer-specific data (knock retard, wheel speeds, TPMS ...) once you know the request for your ECU. Formula uses response bytes A, B, C ... e.g. <code>(A*256+B)/4</code>.</p>
      <div id="clist" class="cp"></div>
      <div class="card cp" style="margin-top:10px">
        <input id="cn" placeholder="Name (e.g. Knock retard cyl 1)">
        <div class="row"><input id="ch" placeholder="Header (e.g. 7E0)"><input id="cc" placeholder="Request (e.g. 2101)"></div>
        <div class="row"><input id="cp" placeholder="Reply prefix (e.g. 6101)"><input id="cu" placeholder="Unit" style="width:90px"></div>
        <input id="cf" placeholder="Formula (e.g. (A*256+B)/100)">
        <button class="btn" id="cadd">Add custom PID</button></div>
      <h2 class="sec">Adapter terminal</h2>
      <div class="term" id="term"></div>
      <div class="row" style="margin-top:8px"><input id="tcmd" placeholder="AT or hex command, e.g. ATRV or 0105" autocapitalize="characters"><button class="btn sm" id="tsend">Send</button></div>
      <h2 class="sec">About</h2><p class="note">Reads standard SAE J1979 OBD-II data through an ELM327-compatible Bluetooth or Wi-Fi adapter. Sensors your ECU does not report show as N/A. Read-only except "Clear codes". Do not use the app while driving; have a passenger operate it.</p>`;
  }
  function renderCustomList() {
    const el = $('#clist'); if (!el) return;
    el.innerHTML = custom.map((c, i) => `<div class="card row"><div style="flex:1"><b>${esc(c.name)}</b><div class="note">${esc(c.header || 'default')} &middot; ${esc(c.cmd)} &rarr; ${esc(c.prefix)} &middot; ${esc(c.formula)} ${esc(c.unit || '')}</div></div>
      <button class="btn sm" data-t="${i}">${c.on ? 'On' : 'Off'}</button><button class="btn sm" data-d="${i}">&times;</button></div>`).join('') || '<div class="note">No custom PIDs yet.</div>';
    $$('[data-t]', el).forEach((b) => { b.onclick = () => { custom[+b.dataset.t].on = !custom[+b.dataset.t].on; save('sso.custom', custom); renderCustomList(); }; });
    $$('[data-d]', el).forEach((b) => { b.onclick = () => { custom.splice(+b.dataset.d, 1); save('sso.custom', custom); st.custom = {}; renderCustomList(); }; });
  }
  function bindSettings() {
    $('#sconn').onclick = showConnect;
    const d = $('#sdis'); if (d) d.onclick = () => disconnect();
    $$('#units button').forEach((b) => { b.onclick = () => { S.imperial = b.dataset.u === 'i'; saveSettings(); $$('#units button').forEach((x) => x.classList.toggle('act', x === b)); }; });
    renderCustomList();
    $('#cadd').onclick = () => {
      const c = { name: $('#cn').value.trim(), header: $('#ch').value.trim().toUpperCase(), cmd: $('#cc').value.trim().toUpperCase(), prefix: $('#cp').value.trim().toUpperCase(), unit: $('#cu').value.trim(), formula: $('#cf').value.trim(), on: true };
      if (!c.name || !c.cmd || !c.formula) return toast('Name, request and formula are required');
      if (!/^[A-H0-9+\-*\/%().\s<>&|^~]+$/.test(c.formula)) return toast('Formula may only use A-H, numbers and + - * / % ( ) & | ^ << >>');
      try { new Function('A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'return (' + c.formula + ');'); } catch (e) { return toast('Formula error'); }
      custom.push(c); save('sso.custom', custom); renderCustomList();
      ['cn', 'ch', 'cc', 'cp', 'cu', 'cf'].forEach((id) => { $('#' + id).value = ''; });
    };
    const term = $('#term');
    const send = async () => {
      const inp = $('#tcmd'), cmd = inp.value.trim().toUpperCase(); if (!cmd) return;
      if (!st.connected) { term.textContent += 'Not connected\n'; return; }
      if (/^04/.test(cmd) || /^ATZ/.test(cmd)) { term.textContent += '> ' + cmd + '\n(blocked in terminal - use the Diagnose screen)\n'; return; }
      term.textContent += '> ' + cmd + '\n'; inp.value = '';
      try { const r = await bus(() => st.transport.request(cmd, 6000)); term.textContent += r.replace(/\r/g, '\n').replace(/\n+/g, '\n').trim() + '\n'; }
      catch (e) { term.textContent += 'error: ' + e.message + '\n'; }
      term.scrollTop = term.scrollHeight;
    };
    $('#tsend').onclick = send; $('#tcmd').onkeydown = (e) => { if (e.key === 'Enter') send(); };
  }

  /* ----------------------------------------------------------------- misc UI */
  function modal(title, html, actions) {
    const m = $('#modal'); m.classList.remove('hide');
    m.innerHTML = `<div class="box"><h3>${esc(title)}</h3><div class="note" style="font-size:14px">${html}</div><div class="acts"></div></div>`;
    const acts = $('.acts', m);
    actions.forEach((a) => { const b = document.createElement('button'); b.className = 'btn ' + (a.cls || ''); b.textContent = a.label; b.onclick = () => { m.classList.add('hide'); if (a.fn) a.fn(); }; acts.appendChild(b); });
  }
  function toast(msg) { modal('Notice', esc(msg), [{ label: 'OK', cls: 'blue' }]); }

  function buildNav() {
    $('#nav').innerHTML = SCREENS.map(([id, label, icon]) => `<button data-s="${id}" class="${id === st.screen ? 'act' : ''}"><svg viewBox="0 0 24 24">${icon}</svg><span>${label}</span></button>`).join('');
    $$('#nav button').forEach((b) => { b.onclick = () => go(b.dataset.s); });
  }
  function go(id) { st.screen = id; $$('#nav button').forEach((b) => b.classList.toggle('act', b.dataset.s === id)); buildScreen(); }

  window.onBackPressed = function () {
    if (!$('#modal').classList.contains('hide')) { $('#modal').classList.add('hide'); return true; }
    if (!$('#sheet').classList.contains('hide') && st.connected) { hideSheet(); return true; }
    if (st.screen !== 'dash') { go('dash'); return true; }
    return false;
  };

  /* ----------------------------------------------------------------- boot */
  if (hasAndroid) android = new AndroidTransport();
  $('#mil').onclick = () => go('diag');
  $('#conn').onclick = showConnect;
  buildNav();
  buildScreen();
  showConnect();
  window.__obd = { st, go, connect, S };   // handy for debugging / automated checks
})();
