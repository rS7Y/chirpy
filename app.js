/* Chirpy — send files between devices over sound.
 *
 * Transport: ggwave (FSK + Reed-Solomon FEC). Each acoustic "frame" carries <=140 bytes
 * and is integrity-checked by ggwave's error correction, so any frame the receiver decodes
 * is trustworthy. We layer a tiny chunking protocol on top so arbitrary files survive a
 * one-way, half-duplex, lossy channel with NO back-channel:
 *
 *   - The sender broadcasts a MANIFEST frame (filename, size, chunk count, whole-file CRC32)
 *     plus DATA frames (index + up to 128 bytes), and loops forever re-broadcasting them.
 *   - The receiver collects whatever frames it hears, in any order, across repeated passes,
 *     fills in gaps, and once it holds every chunk it verifies the CRC32 and offers a download.
 *
 * That "just keep looping" design means we never need the receiver to talk back.
 */

(() => {
  'use strict';

  // ---- protocol constants -------------------------------------------------
  const MAGIC = 0xC4;          // marks a Chirpy frame (cheap sanity filter)
  const TYPE_MANIFEST = 0x01;
  const TYPE_DATA = 0x02;
  const CHUNK_DATA = 128;      // data bytes per DATA frame (frame = 6 hdr + 128 = 134 <= 140)
  const GAP_SEC = 0.14;        // silence between frames so the decoder can separate them
  const MANIFEST_EVERY = 8;    // re-send the manifest every N data frames within a pass
  const MAX_NAME = 110;        // bytes of filename we carry in the manifest

  // UI speed -> ggwave protocol enum name (audible vs ultrasound chosen at runtime)
  const SPEEDS = { NORMAL: 'NORMAL', FAST: 'FAST', FASTEST: 'FASTEST' };

  // ---- ggwave / audio bootstrap ------------------------------------------
  let ggwave = null;     // the resolved ggwave module
  let instance = null;   // ggwave instance (does both RX and TX)
  let audioCtx = null;
  let sampleRate = 48000;

  async function ensureAudio() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('Web Audio is not supported in this browser.');
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    sampleRate = audioCtx.sampleRate;

    if (!ggwave) {
      if (typeof ggwave_factory !== 'function') throw new Error('ggwave failed to load.');
      ggwave = await ggwave_factory();
      ggwave.disableLog && ggwave.disableLog();
    }
    if (!instance) {
      const p = ggwave.getDefaultParameters();
      // Match ggwave to the actual hardware sample rate (iOS is often 44100, not 48000).
      p.sampleRateInp = sampleRate;
      p.sampleRateOut = sampleRate;
      p.sampleRate = sampleRate;
      instance = ggwave.init(p);
    }
    return ggwave;
  }

  function protocolId(speed, ultrasound) {
    const band = ultrasound ? 'ULTRASOUND' : 'AUDIBLE';
    return ggwave.ProtocolId['GGWAVE_PROTOCOL_' + band + '_' + SPEEDS[speed]];
  }

  // ---- encode/decode helpers ---------------------------------------------
  // encode returns an Int8Array view into WASM static memory (bytes of F32 samples);
  // copy it out immediately and reinterpret as Float32.
  function encodeToFloat32(payloadBytes, proto, volume) {
    const view = ggwave.encode(instance, payloadBytes, proto, volume);
    const bytes = new Uint8Array(view.length);
    bytes.set(new Uint8Array(view.buffer, view.byteOffset, view.length));
    return new Float32Array(bytes.buffer);
  }

  // mic block (Float32 samples) -> decoded payload bytes (or null)
  function decodeBlock(f32) {
    const i8 = new Int8Array(f32.buffer, f32.byteOffset, f32.byteLength); // reinterpret as bytes
    const view = ggwave.decode(instance, i8);
    if (!view || view.length === 0) return null;
    const out = new Uint8Array(view.length);
    out.set(new Uint8Array(view.buffer, view.byteOffset, view.length));
    return out;
  }

  // ---- CRC32 --------------------------------------------------------------
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  // ---- frame builders / parsers ------------------------------------------
  // Manifest: [MAGIC, TYPE, sid:u16, totalChunks:u16, chunkSize:u16, fileSize:u32,
  //            crc32:u32, nameLen:u8, name:utf8...]
  function buildManifest(m) {
    const nameBytes = new TextEncoder().encode(m.name).slice(0, MAX_NAME);
    const buf = new Uint8Array(17 + nameBytes.length);
    const dv = new DataView(buf.buffer);
    dv.setUint8(0, MAGIC);
    dv.setUint8(1, TYPE_MANIFEST);
    dv.setUint16(2, m.sid);
    dv.setUint16(4, m.totalChunks);
    dv.setUint16(6, CHUNK_DATA);
    dv.setUint32(8, m.fileSize);
    dv.setUint32(12, m.crc);
    dv.setUint8(16, nameBytes.length);
    buf.set(nameBytes, 17);
    return buf;
  }
  function buildData(sid, index, chunkBytes) {
    const buf = new Uint8Array(6 + chunkBytes.length);
    const dv = new DataView(buf.buffer);
    dv.setUint8(0, MAGIC);
    dv.setUint8(1, TYPE_DATA);
    dv.setUint16(2, sid);
    dv.setUint16(4, index);
    buf.set(chunkBytes, 6);
    return buf;
  }
  function parseFrame(bytes) {
    if (!bytes || bytes.length < 2 || bytes[0] !== MAGIC) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const type = bytes[1];
    if (type === TYPE_MANIFEST) {
      if (bytes.length < 17) return null;
      const nameLen = dv.getUint8(16);
      const name = new TextDecoder().decode(bytes.subarray(17, 17 + nameLen)) || 'file';
      return {
        type, sid: dv.getUint16(2), totalChunks: dv.getUint16(4), chunkSize: dv.getUint16(6),
        fileSize: dv.getUint32(8), crc: dv.getUint32(12), name,
      };
    }
    if (type === TYPE_DATA) {
      if (bytes.length < 6) return null;
      return { type, sid: dv.getUint16(2), index: dv.getUint16(4), data: bytes.subarray(6) };
    }
    return null;
  }

  // ---- small DOM helpers --------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const fmtBytes = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(2) + ' MB';
  const fmtTime = (s) => {
    s = Math.round(s);
    return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's';
  };
  function logTo(el, msg) {
    const d = document.createElement('div');
    d.textContent = '› ' + msg;
    el.prepend(d);
    while (el.childElementCount > 60) el.removeChild(el.lastChild);
  }

  // =========================================================================
  //  TABS
  // =========================================================================
  const tabSend = $('tabSend'), tabRecv = $('tabRecv');
  function selectTab(which) {
    const send = which === 'send';
    tabSend.setAttribute('aria-selected', send);
    tabRecv.setAttribute('aria-selected', !send);
    $('panelSend').classList.toggle('active', send);
    $('panelRecv').classList.toggle('active', !send);
  }
  tabSend.onclick = () => selectTab('send');
  tabRecv.onclick = () => selectTab('recv');

  // =========================================================================
  //  SEND
  // =========================================================================
  const sendLog = $('sendLog');
  let curFile = null;       // { name, bytes:Uint8Array }
  let sending = false;
  let curSource = null;
  let curSpeed = 'FAST';

  // file selection
  const fileInput = $('fileInput'), drop = $('drop'), filebox = $('filebox');
  drop.onclick = () => fileInput.click();
  fileInput.onchange = (e) => { if (e.target.files[0]) loadFile(e.target.files[0]); };
  ['dragover', 'dragenter'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('drag'); }));
  drop.addEventListener('drop', (e) => { if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); });
  $('fClear').onclick = () => { curFile = null; filebox.classList.remove('show'); drop.style.display = ''; $('btnSend').disabled = true; updateEta(); };

  async function loadFile(file) {
    const buf = new Uint8Array(await file.arrayBuffer());
    curFile = { name: file.name, bytes: buf };
    $('fName').textContent = file.name;
    const chunks = Math.max(1, Math.ceil(buf.length / CHUNK_DATA));
    $('fSub').textContent = fmtBytes(buf.length) + ' · ' + chunks + ' chunk' + (chunks > 1 ? 's' : '');
    filebox.classList.add('show');
    drop.style.display = 'none';
    $('btnSend').disabled = false;
    updateEta();
    logTo(sendLog, 'Loaded ' + file.name + ' (' + fmtBytes(buf.length) + ')');
  }

  // speed selector
  $('speedSeg').querySelectorAll('button').forEach(b => {
    b.onclick = () => {
      $('speedSeg').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', 'false'));
      b.setAttribute('aria-pressed', 'true');
      curSpeed = b.dataset.speed;
      updateEta();
    };
  });
  $('ultra').onchange = updateEta;

  // Rough per-pass ETA from measured per-byte rates (avoids encoding every frame just to time it).
  const RATE = { NORMAL: 10.0, FAST: 14.6, FASTEST: 27.1 }; // effective data B/s incl. overhead
  function updateEta() {
    if (!curFile) { $('fSub') && null; return; }
    const chunks = Math.max(1, Math.ceil(curFile.bytes.length / CHUNK_DATA));
    const bytesPerPass = chunks * CHUNK_DATA;
    const passSec = bytesPerPass / RATE[curSpeed] + chunks * GAP_SEC;
    const sub = $('fSub');
    sub.textContent = fmtBytes(curFile.bytes.length) + ' · ' + chunks + ' chunk' + (chunks > 1 ? 's' : '') +
      ' · ~' + fmtTime(passSec) + '/pass';
  }

  // transmit
  $('btnSend').onclick = () => sending ? stopSend() : startSend();

  function randSid() {
    const a = new Uint8Array(2);
    (window.crypto || {}).getRandomValues ? crypto.getRandomValues(a) : (a[0] = Date.now() & 255, a[1] = (Date.now() >> 8) & 255);
    return ((a[0] << 8) | a[1]) || 1;
  }

  async function startSend() {
    if (!curFile) return;
    try { await ensureAudio(); }
    catch (err) { logTo(sendLog, 'Audio error: ' + err.message); return; }

    sending = true;
    const btn = $('btnSend');
    btn.classList.add('stop');
    btn.innerHTML = '⏹ Stop';
    $('sendProg').classList.add('show');
    $('eqSend').classList.add('live');

    const bytes = curFile.bytes;
    const total = Math.max(1, Math.ceil(bytes.length / CHUNK_DATA));
    const sid = randSid();
    const ultra = $('ultra').checked;
    const proto = protocolId(curSpeed, ultra);
    const volume = parseInt($('vol').value, 10);
    const manifest = buildManifest({ sid, totalChunks: total, fileSize: bytes.length, crc: crc32(bytes), name: curFile.name });

    logTo(sendLog, 'Transmitting "' + curFile.name + '" · ' + total + ' chunks · ' + curSpeed.toLowerCase() + (ultra ? ' · silent' : ''));

    // Build one pass: manifest, then chunks with the manifest re-injected periodically.
    function buildPass() {
      const seq = [{ kind: 'M' }];
      for (let i = 0; i < total; i++) {
        if (i > 0 && i % MANIFEST_EVERY === 0) seq.push({ kind: 'M' });
        seq.push({ kind: 'D', i });
      }
      return seq;
    }

    let pass = 1, pos = 0, seq = buildPass();

    const playNext = () => {
      if (!sending) return;
      if (pos >= seq.length) { pass++; pos = 0; seq = buildPass(); logTo(sendLog, 'Pass ' + pass + ' …'); }
      const item = seq[pos++];

      let payload, label;
      if (item.kind === 'M') { payload = manifest; label = 'manifest'; }
      else {
        const off = item.i * CHUNK_DATA;
        payload = buildData(sid, item.i, bytes.subarray(off, Math.min(off + CHUNK_DATA, bytes.length)));
        label = 'chunk ' + (item.i + 1) + '/' + total;
      }

      let wave;
      try { wave = encodeToFloat32(payload, proto, volume); }
      catch (err) { logTo(sendLog, 'Encode error: ' + err.message); stopSend(); return; }

      const ab = audioCtx.createBuffer(1, wave.length, sampleRate);
      ab.getChannelData(0).set(wave);
      const src = audioCtx.createBufferSource();
      src.buffer = ab;
      src.connect(audioCtx.destination);
      curSource = src;

      // progress reflects coverage within the current pass
      const done = item.kind === 'D' ? item.i + 1 : 0;
      if (item.kind === 'D') {
        const pct = Math.round(((item.i + 1) / total) * 100);
        $('sendBar').style.width = pct + '%';
        $('sendPct').textContent = pct + '%';
      }
      $('sendStat').textContent = 'Pass ' + pass + ' · ' + label;

      src.onended = () => { if (sending) setTimeout(playNext, GAP_SEC * 1000); };
      try { src.start(); } catch (err) { logTo(sendLog, 'Playback error: ' + err.message); stopSend(); }
    };
    playNext();
  }

  function stopSend() {
    sending = false;
    if (curSource) { try { curSource.stop(); } catch (e) {} curSource = null; }
    const btn = $('btnSend');
    btn.classList.remove('stop');
    btn.innerHTML = '📤 Transmit';
    $('eqSend').classList.remove('live');
    $('sendStat').textContent = 'Stopped';
    logTo(sendLog, 'Stopped.');
  }

  // =========================================================================
  //  RECEIVE
  // =========================================================================
  const recvLog = $('recvLog');
  let listening = false;
  let micStream = null, micSource = null, processor = null;
  const sessions = new Map();   // sid -> { manifest?, chunks:Map(idx->Uint8Array), done }
  let activeSid = null;

  $('btnRecv').onclick = () => listening ? stopRecv() : startRecv();

  async function startRecv() {
    try {
      await ensureAudio();
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
        video: false,
      });
    } catch (err) {
      const msg = (err && err.name === 'NotAllowedError')
        ? 'Microphone permission denied. Allow mic access and try again.'
        : (location.protocol !== 'https:' && location.hostname !== 'localhost')
          ? 'Microphone needs HTTPS. Open this page over https:// (or localhost).'
          : ('Mic error: ' + (err && err.message || err));
      logTo(recvLog, msg);
      showRecvError(msg);
      return;
    }

    listening = true;
    const btn = $('btnRecv');
    btn.classList.add('stop');
    btn.innerHTML = '⏹ Stop listening';
    $('recvLive').classList.add('show');
    $('recvProg').classList.add('show');
    $('micState').textContent = 'listening';
    logTo(recvLog, 'Listening… keep the sender close.');

    micSource = audioCtx.createMediaStreamSource(micStream);
    const bufSize = 4096;
    processor = (audioCtx.createScriptProcessor || audioCtx.createJavaScriptNode).call(audioCtx, bufSize, 1, 1);
    processor.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      // mic level meter (RMS)
      let sum = 0;
      for (let i = 0; i < input.length; i += 16) sum += input[i] * input[i];
      const rms = Math.sqrt(sum / (input.length / 16));
      $('micBar').style.width = Math.min(100, rms * 320) + '%';

      let payload;
      try { payload = decodeBlock(input); } catch (err) { return; }
      if (payload) handleFrame(payload);
    };
    micSource.connect(processor);
    processor.connect(audioCtx.destination); // required for the callback to fire; we emit no output
  }

  function stopRecv() {
    listening = false;
    if (processor) { processor.disconnect(); processor.onaudioprocess = null; processor = null; }
    if (micSource) { micSource.disconnect(); micSource = null; }
    if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
    const btn = $('btnRecv');
    btn.classList.remove('stop');
    btn.innerHTML = '🎤 Start listening';
    $('micState').textContent = 'off';
    $('micBar').style.width = '0%';
    logTo(recvLog, 'Stopped listening.');
  }

  function session(sid) {
    let s = sessions.get(sid);
    if (!s) { s = { manifest: null, chunks: new Map(), done: false }; sessions.set(sid, s); }
    return s;
  }

  function handleFrame(payload) {
    const f = parseFrame(payload);
    if (!f) return;
    const s = session(f.sid);
    if (s.done) return;

    if (f.type === TYPE_MANIFEST) {
      if (!s.manifest) {
        s.manifest = f;
        logTo(recvLog, 'Incoming: "' + f.name + '" · ' + fmtBytes(f.fileSize) + ' · ' + f.totalChunks + ' chunks');
      }
      if (activeSid !== f.sid) { activeSid = f.sid; }
    } else if (f.type === TYPE_DATA) {
      if (activeSid === null) activeSid = f.sid;
      if (!s.chunks.has(f.index)) {
        s.chunks.set(f.index, f.data.slice());
        if (!s.manifest) logTo(recvLog, 'Heard chunk ' + (f.index + 1) + ' (waiting for file info…)');
      }
    }
    renderRecv(f.sid, s);
    tryComplete(f.sid, s);
  }

  function renderRecv(sid, s) {
    if (sid !== activeSid) return;
    if (s.manifest) {
      const m = s.manifest;
      const have = s.chunks.size, total = m.totalChunks;
      const pct = Math.round((have / total) * 100);
      $('rName').textContent = m.name;
      $('rSub').textContent = fmtBytes(m.fileSize) + ' · receiving over sound';
      $('recvBar').style.width = pct + '%';
      $('recvPct').textContent = pct + '%';
      $('recvStat').textContent = have + ' / ' + total + ' chunks';
    } else {
      $('rName').textContent = 'Incoming file…';
      $('rSub').textContent = 'Heard ' + s.chunks.size + ' chunk(s); waiting for file info';
    }
  }

  function tryComplete(sid, s) {
    if (s.done || !s.manifest) return;
    if (s.chunks.size < s.manifest.totalChunks) return;

    const m = s.manifest;
    const out = new Uint8Array(m.fileSize);
    for (let i = 0; i < m.totalChunks; i++) {
      const c = s.chunks.get(i);
      if (!c) return; // not actually complete
      out.set(c.subarray(0, Math.min(c.length, m.fileSize - i * m.chunkSize)), i * m.chunkSize);
    }
    const crc = crc32(out);
    if (crc === m.crc) {
      s.done = true;
      logTo(recvLog, '✅ Complete & verified: ' + m.name);
      showResult(m.name, out, true);
    } else {
      // Near-impossible (ggwave FEC-validates every frame). Drop chunks and re-collect on the next pass.
      logTo(recvLog, '⚠️ Checksum mismatch — re-collecting; keep the sender playing.');
      s.chunks.clear();
      $('recvBar').style.width = '0%';
      $('recvPct').textContent = '0%';
    }
  }

  // ---- result / download --------------------------------------------------
  const MIME = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
    pdf: 'application/pdf', txt: 'text/plain', md: 'text/plain', json: 'application/json', csv: 'text/csv',
    html: 'text/html', js: 'text/javascript', css: 'text/css', zip: 'application/zip', mp3: 'audio/mpeg', wav: 'audio/wav',
  };
  function mimeFor(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    return MIME[ext] || 'application/octet-stream';
  }
  function showResult(name, bytes, ok) {
    const box = $('recvResult');
    const type = mimeFor(name);
    const blob = new Blob([bytes], { type });
    const url = URL.createObjectURL(blob);

    let preview = '';
    if (type.startsWith('image/')) {
      preview = '<div class="preview"><img src="' + url + '" alt="received image" /></div>';
    } else if (type.startsWith('text/') || type === 'application/json') {
      let txt = '';
      try { txt = new TextDecoder().decode(bytes.subarray(0, 4000)); } catch (e) {}
      preview = '<div class="preview"><pre></pre></div>';
      // set text content safely after insert
      setTimeout(() => { const pre = box.querySelector('pre'); if (pre) pre.textContent = txt; }, 0);
    }

    box.innerHTML =
      '<div class="resultcard ' + (ok ? '' : 'bad') + '">' +
        '<div class="ttl">' + (ok ? '✅ File received' : '⚠️ Received with checksum mismatch') + '</div>' +
        '<div class="sub">' + escapeHtml(name) + ' · ' + fmtBytes(bytes.length) + '</div>' +
        preview +
        '<a class="dl" href="' + url + '" download="' + escapeAttr(name) + '">⬇️ Save “' + escapeHtml(name) + '”</a>' +
      '</div>';
    box.classList.add('show');
  }
  function showRecvError(msg) {
    const box = $('recvResult');
    box.innerHTML = '<div class="resultcard bad"><div class="ttl">⚠️ Can’t listen</div><div class="sub">' + escapeHtml(msg) + '</div></div>';
    box.classList.add('show');
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function escapeAttr(s) { return escapeHtml(s); }

  // ---- keep screen awake while transferring (best effort) -----------------
  let wakeLock = null;
  async function requestWake() { try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {} }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (sending || listening)) requestWake(); });
  ['btnSend', 'btnRecv'].forEach(id => $(id).addEventListener('click', requestWake));

})();
