/* =========================================================================
   LOVENSE UI — header device chip + settings panel + control-bar Vibe toggle.

   Two surfaces (LOVENSE_SPEC.md §8), both app-token themed:
     A. control-bar "Vibe" button injected next to Loop (beatbar's playMedia
        wrapper pattern — no player-render files touched);
     B. header chip left of the Obsession Score (or first in the header)
        opening the settings popover: IP/connect, device pick + battery,
        intensity min/max, latency lead (Test auto-calibrates), mode, Test,
        Disconnect.

   Stage uses the same toy: player-lib/toy-link.js (ToyLink) saves what is
   connected and changed here to the server, and writes the server's values
   back (refresh). Only the gestures below call it; Disconnect is the only
   thing that takes the toy away from Stage.
   ========================================================================= */
(function () {
  const DEFAULT_IP_HINT = '10.0.0.127';
  /** The link to Stage (player-lib/toy-link.js), when it is loaded. */
  const link = () => (typeof ToyLink !== 'undefined' && ToyLink ? ToyLink : null);
  const tellLink = (fn, ...a) => { const L = link(); if (L && typeof L[fn] === 'function') { try { L[fn](...a); } catch {} } };
  const STAGE_LINE = 'Stage uses this toy too. Turn it on from the toy button on the Stage bar.';

  /* ── Header chip ───────────────────────────────────────────────────────── */

  function buildChip() {
    const btns = document.querySelector('.header-buttons');
    if (!btns || document.getElementById('lovenseChip')) return;
    const chip = document.createElement('button');
    chip.id = 'lovenseChip';
    chip.className = 'header-btn lovense-chip';
    chip.title = 'Lovense device: connection and sync settings';
    chip.setAttribute('aria-label', 'Lovense device');
    chip.onclick = togglePanel;
    const gamify = document.getElementById('gamifyChip');
    if (gamify) btns.insertBefore(chip, gamify);
    else btns.insertBefore(chip, btns.firstChild);
    renderChip();
  }

  function renderChip() {
    const chip = document.getElementById('lovenseChip');
    if (!chip) return;
    const d = LovenseApi.getActiveDevice();
    if (LovenseApi.isConnected && d) {
      // The 💟 is Classic only: Modern's pill shows the colored dot alone.
      chip.innerHTML = `<span class="vi-c">💟 </span><span class="lovense-chip-name">${escapeHtml(d.nickname)}</span>` +
        `<span class="lovense-dot lovense-dot-on"></span>` +
        (d.battery ? `<span class="lovense-chip-batt">${d.battery}%</span>` : '');
    } else {
      chip.innerHTML = `<span class="vi-c">💟 </span><span class="lovense-dot"></span>`;
    }
  }

  /* ── Settings panel ────────────────────────────────────────────────────── */

  /** Classic's glyph, Modern's line icon (player-lib/icons.js). */
  const ic = (emoji, name) => (typeof vaultIconSwap === 'function' ? vaultIconSwap(emoji, name) : escapeHtml(emoji));

  function togglePanel() {
    if (document.getElementById('lovensePanel')) { closePanel(); return; }
    openPanel();
  }

  /** Close the panel and drop its window listeners. focusChip: hand focus
   *  back to the header chip (Esc and the close button). */
  function closePanel(focusChip) {
    const panel = document.getElementById('lovensePanel');
    if (!panel) return;
    panel._cleanup?.();
    panel.remove();
    if (focusChip) document.getElementById('lovenseChip')?.focus({ preventScroll: true });
  }

  function openPanel() {
    closePanel();
    const cfg = LovenseSync.cfg;
    const savedIp = LovenseApi.savedIP() || DEFAULT_IP_HINT;
    const panel = document.createElement('div');
    panel.id = 'lovensePanel';
    panel.className = 'lovense-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Lovense device');
    // .m-* classes only take effect in Modern (css/layout-modern.css)
    panel.innerHTML = `
      <div class="lovense-row lovense-status-row">
        <span class="lovense-status-wrap"><span class="lovense-dot" id="lovDot"></span><span id="lovStatus" class="lovense-status" role="status"></span></span>
        <button class="lovense-x" id="lovClose" title="Close" aria-label="Close">${ic('✕', 'close')}</button>
      </div>
      <div class="lovense-row lovense-stage-line" id="lovStageLine" hidden>${STAGE_LINE}</div>
      <div class="lovense-row">
        <label class="lovense-lbl" for="lovIp">IP</label>
        <input type="text" class="lovense-input m-field" id="lovIp" value="${escapeHtml(savedIp)}" placeholder="${DEFAULT_IP_HINT}" autocomplete="off" spellcheck="false">
        <button class="lovense-btn m-btn" id="lovConnect">Connect</button>
        <button class="lovense-btn m-btn" id="lovScan" title="Try the saved address, then look through the usual home network addresses">Scan</button>
      </div>
      <div class="lovense-row lovense-devices" id="lovDevices"></div>
      <div class="lovense-row lovense-actuators" id="lovActuators"></div>
      <div class="lovense-row">
        <span class="lovense-lbl">Min</span>
        <input type="range" id="lovMin" min="0" max="19" step="1" value="${cfg.min}">
        <span class="lovense-num" id="lovMinV">${cfg.min}</span>
        <span class="lovense-lbl">Max</span>
        <input type="range" id="lovMax" min="1" max="20" step="1" value="${cfg.max}">
        <span class="lovense-num" id="lovMaxV">${cfg.max}</span>
      </div>
      <div class="lovense-row">
        <span class="lovense-lbl" title="Commands are sent this far ahead so they land on the beat. Test device measures it.">Lead</span>
        <input type="range" id="lovLead" min="0" max="400" step="10" value="${cfg.leadMs}">
        <span class="lovense-num" id="lovLeadV">${cfg.leadMs} ms</span>
      </div>
      <div class="lovense-row" role="radiogroup" aria-label="Mode">
        <span class="lovense-lbl">Mode</span>
        <span class="lovense-seg">
          <label class="lovense-radio"><input type="radio" name="lovMode" value="energy" ${cfg.mode === 'energy' ? 'checked' : ''}> Follow energy</label>
          <label class="lovense-radio"><input type="radio" name="lovMode" value="pulse" ${cfg.mode === 'pulse' ? 'checked' : ''}> Beat pulses</label>
        </span>
      </div>
      <div class="lovense-row lovense-actions" id="lovActions" hidden>
        <button class="lovense-btn lovense-btn-primary m-btn is-primary" id="lovTest" title="A short 1.5 second ramp on the device. It also measures the lead.">${ic('▶ ', 'play')}Test device</button>
        <button class="lovense-btn lovense-btn-danger m-btn" id="lovDisconnect">Disconnect</button>
      </div>
      <div class="lovense-hint">Works on your local network only; nothing leaves it. Press Esc while it syncs to stop the device at once.</div>
    `;
    document.body.appendChild(panel);

    // Anchor under the chip
    const chip = document.getElementById('lovenseChip');
    if (chip) {
      const r = chip.getBoundingClientRect();
      panel.style.top = (r.bottom + 8) + 'px';
      panel.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
    }

    const q = (sel) => panel.querySelector(sel);
    q('#lovClose').addEventListener('click', () => closePanel(true));

    // Outside click closes (capture, like the beat-bar panel)
    const outside = (e) => {
      if (!panel.isConnected) { document.removeEventListener('pointerdown', outside, true); return; }
      if (e.target.closest('#lovensePanel') || e.target.closest('#lovenseChip')) return;
      closePanel();
    };
    document.addEventListener('pointerdown', outside, true);
    // Esc closes the panel. It does not stop the event: Esc is also the
    // sync's instant stop (lovense-sync.js), and both should happen.
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (typeof vaultDialogOpen === 'function' && vaultDialogOpen()) return;
      closePanel(true);
    };
    document.addEventListener('keydown', onKey);
    panel._cleanup = () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', onKey);
    };

    q('#lovConnect').addEventListener('click', () => doConnect(q('#lovIp').value));
    q('#lovIp').addEventListener('keydown', (e) => { if (e.key === 'Enter') doConnect(q('#lovIp').value); });
    q('#lovScan').addEventListener('click', async () => {
      setStatus('Looking for your device…');
      try { await LovenseApi.scan().promise; setStatus(null); tellLink('connected'); }
      catch (e) { setStatus(friendlyError(e, 'looking for the device'), 'error'); }
    });

    q('#lovMin').addEventListener('input', (e) => {
      const v = parseInt(e.target.value, 10);
      q('#lovMinV').textContent = v;
      if (v >= LovenseSync.cfg.max) { q('#lovMax').value = v + 1; q('#lovMaxV').textContent = v + 1; LovenseSync.saveCfg({ max: v + 1 }); }
      LovenseSync.saveCfg({ min: v });
      tellLink('cfgChanged', { min: v }, { slider: true });
    });
    q('#lovMax').addEventListener('input', (e) => {
      const v = parseInt(e.target.value, 10);
      q('#lovMaxV').textContent = v;
      if (v <= LovenseSync.cfg.min) { q('#lovMin').value = v - 1; q('#lovMinV').textContent = v - 1; LovenseSync.saveCfg({ min: v - 1 }); }
      LovenseSync.saveCfg({ max: v });
      tellLink('cfgChanged', { max: v }, { slider: true });
    });
    q('#lovLead').addEventListener('input', (e) => {
      const v = parseInt(e.target.value, 10);
      q('#lovLeadV').textContent = v + ' ms';
      LovenseSync.saveCfg({ leadMs: v });
      tellLink('cfgChanged', { leadMs: v }, { slider: true });
    });
    panel.querySelectorAll('input[name="lovMode"]').forEach(r =>
      r.addEventListener('change', () => { LovenseSync.saveCfg({ mode: r.value }); tellLink('cfgChanged', { mode: r.value }); }));

    q('#lovTest').addEventListener('click', async () => {
      const btn = q('#lovTest');
      btn.disabled = true;
      btn.textContent = 'Testing…';
      try {
        const { rttMs } = await LovenseApi.testRamp();
        const lead = Math.max(40, Math.min(400, rttMs));
        LovenseSync.saveCfg({ leadMs: lead });
        tellLink('cfgChanged', { leadMs: lead });
        const slider = q('#lovLead');
        if (slider) { slider.value = lead; q('#lovLeadV').textContent = lead + ' ms'; }
        setStatus(`Test done. The device answered in ${rttMs} ms, so the lead is now ${lead} ms.`, 'ok');
      } catch (e) {
        setStatus(friendlyError(e, 'testing the device'), 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = `${ic('▶ ', 'play')}Test device`;
      }
    });

    q('#lovDisconnect').addEventListener('click', () => {
      LovenseSync.setEnabled(false);
      LovenseApi.disconnect();
      // The one thing that takes the toy away from Stage too.
      tellLink('disconnected');
      renderPanelState();
    });

    renderPanelState();
    // The values Stage and Settings › Toys last saved (they are the same ones).
    if (link() && typeof link().start === 'function') Promise.resolve(link().start()).catch(() => {});
  }

  async function doConnect(ip) {
    setStatus('Connecting…');
    try {
      const { devices, transport } = await LovenseApi.connect(ip);
      setStatus(`Connected (${transport}), ${devices.length} device${devices.length === 1 ? '' : 's'}`, 'ok');
      tellLink('connected');
    } catch (e) {
      setStatus(friendlyError(e, 'connecting to the device'), 'error');
    }
  }

  /** The status line. text: a message (tone 'ok' / 'error' colours it);
   *  null: the connection state. The dot beside it is drawn in CSS. */
  function setStatus(text, tone) {
    const el = document.getElementById('lovStatus');
    if (!el) return;
    const dot = document.getElementById('lovDot');
    const on = LovenseApi.isConnected;
    dot?.classList.toggle('lovense-dot-on', on);
    el.classList.toggle('on', on && (text == null || tone === 'ok'));
    el.classList.toggle('error', tone === 'error');
    if (text != null) { el.textContent = text; return; }
    const d = LovenseApi.getActiveDevice();
    el.textContent = on && d
      ? `Connected: ${d.nickname} (${LovenseApi.transport})`
      : 'Not connected';
  }

  function renderPanelState() {
    const panel = document.getElementById('lovensePanel');
    if (!panel) return;
    setStatus(null);
    // Test and Disconnect only do something with a device connected
    const actions = panel.querySelector('#lovActions');
    if (actions) actions.hidden = !LovenseApi.isConnected;
    const stageLine = panel.querySelector('#lovStageLine');
    if (stageLine) stageLine.hidden = !LovenseApi.isConnected;
    const wrap = panel.querySelector('#lovDevices');
    if (!LovenseApi.devices.length) { wrap.innerHTML = ''; return; }
    wrap.innerHTML = '<span class="lovense-lbl">Device</span>' + LovenseApi.devices.map(d => `
      <label class="lovense-radio lovense-device">
        <input type="radio" name="lovDev" value="${escapeHtml(d.id)}" ${d.id === LovenseApi.activeDeviceId ? 'checked' : ''}>
        ${escapeHtml(d.nickname)} <span class="lovense-devmeta">${escapeHtml(d.verb)}${d.battery ? ` · ${d.battery}%` : ''}</span>
      </label>`).join('');
    wrap.querySelectorAll('input[name="lovDev"]').forEach(r =>
      r.addEventListener('change', () => { LovenseApi.setActiveDevice(r.value); tellLink('deviceChanged', r.value); }));
    renderActuators();
  }

  /** Per-device actuator toggles — only shown for multi-actuator devices, so
   *  the extra options appear based on which device is connected. Selection is
   *  saved per device (defaults to vibration only). */
  function renderActuators() {
    const wrap = document.getElementById('lovActuators');
    if (!wrap) return;
    const d = LovenseApi.getActiveDevice();
    const cat = d ? LovenseApi.deviceActuators(d) : [];
    if (!d || cat.length <= 1) { wrap.innerHTML = ''; wrap.style.display = 'none'; return; }
    wrap.style.display = '';
    wrap.innerHTML = '<span class="lovense-lbl">Motors</span>' + cat.map(a => `
      <label class="lovense-radio lovense-actuator">
        <input type="checkbox" data-verb="${escapeHtml(a.verb)}" ${LovenseApi.isActuatorOn(d, a.verb) ? 'checked' : ''}>
        ${escapeHtml(a.label)}
      </label>`).join('');
    wrap.querySelectorAll('input[data-verb]').forEach(cb =>
      cb.addEventListener('change', () => { LovenseApi.setActuatorOn(d, cb.dataset.verb, cb.checked); tellLink('motorsChanged', d); }));
  }

  /** The values changed elsewhere (Stage, Settings › Toys): an open panel shows them. Saves nothing. */
  function refreshPanelValues() {
    const panel = document.getElementById('lovensePanel');
    if (!panel) return;
    const cfg = LovenseSync.cfg;
    const set = (id, v, label) => {
      const el = panel.querySelector(id);
      if (el && document.activeElement !== el) el.value = String(v);
      const out = panel.querySelector(id + 'V');
      if (out && document.activeElement !== el) out.textContent = label;
    };
    set('#lovMin', cfg.min, String(cfg.min));
    set('#lovMax', cfg.max, String(cfg.max));
    set('#lovLead', cfg.leadMs, cfg.leadMs + ' ms');
    panel.querySelectorAll('input[name="lovMode"]').forEach(r => { r.checked = r.value === cfg.mode; });
    renderPanelState();
  }

  /**
   * For Settings › Toys and the Stage bar: open the toy setup (this panel)
   * from elsewhere. available(): the header chip is on this page.
   */
  window.LovenseUI = {
    available: () => !!document.getElementById('lovenseChip'),
    openPanel: () => { if (!document.getElementById('lovenseChip')) return false; openPanel(); return true; },
    closePanel: () => closePanel(),
    refresh: () => { renderChip(); refreshPanelValues(); syncVibeButton(); },
  };

  /* ── Control-bar Vibe toggle (next to the repeat button) ───────────────── */

  /** The three things the button can say, in one place so the rendered markup
   *  and the live sync can never disagree about its size or its wording. */
  function vibeState() {
    const on = LovenseSync.enabled;
    const disconnected = on && !LovenseApi.isConnected;
    return {
      on, disconnected,
      label: `Vibe: ${on ? (disconnected ? 'No device' : 'On') : 'Off'}`,
      title: disconnected
        ? 'Vibe is on but no device is connected. Click to open settings'
        : on ? 'Device syncs to the beat. Click to stop'
             : 'Sync a Lovense device to this video’s beat (persists across videos)'
    };
  }

  /* Markup in its final state, rendered with the player's own chrome. Injecting
     it a tick after the controls exist made the whole centre cluster jump
     sideways on every Next/Prev; the width is pinned in CSS so the label can
     change without moving anything either. */
  function renderVibeButton() {
    const s = vibeState();
    // Modern dock (player-modern.js): the device icon, lit while syncing, and
    // only shown once a device is set up. It stays in the markup when hidden
    // so injectVibeButton never adds the audio player's text button beside it.
    if (typeof mpBuildingDock === 'function' && mpBuildingDock()) {
      const setUp = typeof mpDeviceSetUp === 'function' ? mpDeviceSetUp() : true;
      return `<button type="button" id="vibeBtn" class="mp-ic vibe-btn${s.on && !s.disconnected ? ' on' : ''}${s.disconnected ? ' vibe-warn' : ''}"
        onclick="toggleVibe()" title="${escapeHtml(s.title)}" aria-label="Device sync"${setUp ? '' : ' hidden'}>${mpIcon('vibe')}</button>`;
    }
    const cls = 'control-btn vibe-btn'
      + (s.on && !s.disconnected ? ' active' : '')
      + (s.disconnected ? ' vibe-warn' : '');
    return `<button id="vibeBtn" class="${cls}" onclick="toggleVibe()" title="${escapeHtml(s.title)}"
      >${escapeHtml(s.label)}</button>`;
  }
  window.renderVibeButton = renderVibeButton;

  /* Safety net for players that don't render the button themselves (audio),
     and for any re-render that drops it. */
  function injectVibeButton() {
    const anchor = document.getElementById('repeatBtn');
    if (!anchor) return;
    if (!document.getElementById('vibeBtn')) anchor.insertAdjacentHTML('afterend', renderVibeButton());
    syncVibeButton();
  }

  /** A compact Vibe toggle inside the mini player controls, so the device stays
   *  controllable while minimized (the sync itself keeps running regardless). */
  function injectMiniVibeButton() {
    const controls = document.querySelector('#miniPlayer .mini-player-controls');
    if (!controls || document.getElementById('miniVibeBtn')) return;
    const btn = document.createElement('button');
    btn.id = 'miniVibeBtn';
    btn.className = 'mini-ctrl mini-vibe-btn';
    btn.onclick = toggleVibe;
    const closeBtn = controls.querySelector('.mini-close');
    if (closeBtn) controls.insertBefore(btn, closeBtn);
    else controls.appendChild(btn);
    syncVibeButton();
  }

  function syncVibeButton() {
    const on = LovenseSync.enabled;
    const disconnected = on && !LovenseApi.isConnected;

    const full = document.getElementById('vibeBtn');
    if (full && full.classList.contains('mp-ic')) {
      const s = vibeState();
      full.classList.toggle('on', s.on && !s.disconnected);
      full.classList.toggle('vibe-warn', s.disconnected);
      full.title = s.title;
      if (typeof ModernDock !== 'undefined') ModernDock.syncDevice();   // shown once set up, the top bar's chip
    } else if (full) {
      const s = vibeState();
      full.classList.toggle('active', s.on && !s.disconnected);
      full.classList.toggle('vibe-warn', s.disconnected);
      full.textContent = s.label;
      full.title = s.title;
    }

    const mini = document.getElementById('miniVibeBtn');
    if (mini) {
      mini.classList.toggle('active', on && !disconnected);
      mini.classList.toggle('vibe-warn', disconnected);
      mini.innerHTML = typeof vaultIconSwap === 'function' ? vaultIconSwap('💟', 'vibe') : '💟';
      mini.title = disconnected
        ? 'Vibe on but no device connected'
        : on ? 'Vibe on, synced to the beat (click to stop)'
             : 'Sync a Lovense device to the beat';
    }
  }

  async function toggleVibe() {
    let on;
    if (!LovenseApi.isConnected) {
      // Not connected (fresh tab, or another tab took the device): the Vibe
      // click IS the connect gesture — try the saved IP and take control.
      const ip = LovenseApi.savedIP();
      if (!ip) {
        openPanel();
        showToast('💟 Connect your device first');
        return;
      }
      showToast('💟 Connecting…');
      try {
        await LovenseApi.connect(ip);
        tellLink('connected');
      } catch (e) {
        openPanel();
        showErrorToast(e, 'connecting to the device');
        return;
      }
      on = true;              // connect-click means "start", never toggle-off
    } else {
      on = !LovenseSync.enabled;
    }
    LovenseSync.setEnabled(on);
    if (on) {
      attachCurrent();
      // The Modern dock's device button lights up instead
      if (!(typeof mpQuietToast === 'function' && mpQuietToast())) showToast('💟 Vibe on, synced to the beat. It stays on for the next videos.');
    } else if (!(typeof mpQuietToast === 'function' && mpQuietToast())) {
      showToast('Vibe off');
    }
    syncVibeButton();
  }
  window.toggleVibe = toggleVibe;   // the rendered button uses an inline onclick

  /** Point the sync engine at whatever the player is showing right now —
   *  the full player content OR the mini player (they share the media element
   *  when minimized). */
  function attachCurrent() {
    const media = (typeof currentMediaState !== 'undefined') && currentMediaState.currentMediaData;
    if (!media || !['video', 'audio'].includes(media.media_type)) return;
    const el = document.querySelector('#mediaPlayerContent video, #mediaPlayerContent audio')
            || document.querySelector('#miniPlayerMedia video, #miniPlayerMedia audio');
    const item = Library.rowByPath(media.filepath) || media;
    if (el && item?.id) LovenseSync.setMedia(el, item);
  }

  /* ── Boot & player integration (beatbar's wrapper pattern) ─────────────── */

  document.addEventListener('DOMContentLoaded', () => {
    buildChip();
    injectMiniVibeButton();
    LovenseSync.installSafetyNets();
    LovenseApi.onChange = () => {
      renderChip(); renderPanelState(); syncVibeButton();
      // Settings › Toys shows the connection and the battery too.
      try { window.dispatchEvent(new CustomEvent('vault:lovense-change')); } catch {}
    };
    LovenseSync.onStatus = () => syncVibeButton();
    // Another tab clicked Connect and owns the device now — stop driving it
    // (quietly: no Stop) and say so. Clicking Vibe/Connect here takes it back.
    LovenseApi.onReleased = () => {
      LovenseSync.haltQuiet();
      showToast('💟 Another tab took control of the device');
    };

    // NO auto-connect on load — with several tabs open, every tab grabbing
    // the device on startup is exactly how connections trampled each other.
    // Connecting is always an explicit gesture: the panel's Connect/Scan, or
    // the Vibe button (which retries the saved IP itself).

    const orig = playMedia;
    playMedia = function (mediaData, ...rest) {
      // ...rest forwards playMedia's options (the hands-free source flag) —
      // a wrapper that swallows them makes every skip look deliberate.
      orig(mediaData, ...rest);
      LovenseSync.detach();           // media changed → stop device immediately
      if (mediaData && ['video', 'audio'].includes(mediaData.media_type)) {
        // Same tick as the render: a deferred inject reflowed the control row
        // on every file change. The video player already carries the button in
        // its markup, so this just re-syncs it there.
        injectVibeButton();
        if (LovenseSync.enabled) attachCurrent();
      }
    };

    // Minimizing moves the SAME media element into the mini player, so the sync
    // keeps running — re-point it at the mini element (defensive) instead of
    // stopping. Only a true close stops the device.
    if (typeof minimizePlayer === 'function') {
      const origMin = minimizePlayer;
      minimizePlayer = function () {
        origMin.apply(this, arguments);
        injectMiniVibeButton();
        if (LovenseSync.enabled) setTimeout(attachCurrent, 0);
      };
    }
    if (typeof closeMediaPlayer === 'function') {
      const origClose = closeMediaPlayer;
      closeMediaPlayer = function () {
        origClose.apply(this, arguments);
        LovenseSync.detach();         // full player closed → stop device
      };
    }
    if (typeof closeMiniPlayer === 'function') {
      const origCloseMini = closeMiniPlayer;
      closeMiniPlayer = function () {
        origCloseMini.apply(this, arguments);
        LovenseSync.detach();         // mini player closed → stop device
      };
    }
  });
})();
