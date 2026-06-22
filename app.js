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

  // ---- gzip (CompressionStream; iOS Safari 16.4+ / modern Chrome) ----------
  const COMPRESSION_OK = typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
  async function gzip(bytes) {
    const cs = new CompressionStream('gzip');
    const w = cs.writable.getWriter(); w.write(bytes); w.close();
    return new Uint8Array(await new Response(cs.readable).arrayBuffer());
  }
  async function gunzip(bytes) {
    const ds = new DecompressionStream('gzip');
    const w = ds.writable.getWriter(); w.write(bytes); w.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  }

  // ---- frame builders / parsers ------------------------------------------
  // Manifest: [MAGIC, TYPE, sid:u16, totalChunks:u16, chunkSize:u16, xferSize:u32,
  //            crc32:u32, flags:u8 (bit0=gzip), nameLen:u8, name:utf8...]
  function buildManifest(m) {
    const nameBytes = new TextEncoder().encode(m.name).slice(0, MAX_NAME);
    const buf = new Uint8Array(18 + nameBytes.length);
    const dv = new DataView(buf.buffer);
    dv.setUint8(0, MAGIC);
    dv.setUint8(1, TYPE_MANIFEST);
    dv.setUint16(2, m.sid);
    dv.setUint16(4, m.totalChunks);
    dv.setUint16(6, CHUNK_DATA);
    dv.setUint32(8, m.xferSize);     // size of the transmitted byte stream (compressed if gzipped)
    dv.setUint32(12, m.crc);         // crc32 of that transmitted stream
    dv.setUint8(16, m.flags & 0xff); // bit0 = gzip
    dv.setUint8(17, nameBytes.length);
    buf.set(nameBytes, 18);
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
      if (bytes.length < 18) return null;
      const flags = dv.getUint8(16);
      const nameLen = dv.getUint8(17);
      const name = new TextDecoder().decode(bytes.subarray(18, 18 + nameLen)) || 'file';
      return {
        type, sid: dv.getUint16(2), totalChunks: dv.getUint16(4), chunkSize: dv.getUint16(6),
        xferSize: dv.getUint32(8), crc: dv.getUint32(12), flags, name,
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
    if (s < 1) return '<1s';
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
  let curFile = null;       // { name, raw:Uint8Array, xfer?:{bytes,flags} }
  let sending = false;
  let curSource = null;
  let curSpeed = 'FAST';
  let curEngine = 'turbo';  // 'turbo' (fast custom modem) | 'safe' (ggwave)

  // file selection
  const fileInput = $('fileInput'), drop = $('drop'), filebox = $('filebox');
  drop.onclick = () => fileInput.click();
  fileInput.onchange = (e) => { if (e.target.files[0]) loadFile(e.target.files[0]); };
  ['dragover', 'dragenter'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('drag'); }));
  drop.addEventListener('drop', (e) => { if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); });
  $('fClear').onclick = () => { curFile = null; filebox.classList.remove('show'); drop.style.display = ''; $('btnSend').disabled = true; };

  async function loadFile(file) {
    const buf = new Uint8Array(await file.arrayBuffer());
    curFile = { name: file.name, raw: buf, xfer: null };
    $('fName').textContent = file.name;
    $('fSub').textContent = fmtBytes(buf.length) + ' · preparing…';
    filebox.classList.add('show');
    drop.style.display = 'none';
    $('btnSend').disabled = false;
    refreshEta();
    logTo(sendLog, 'Loaded ' + file.name + ' (' + fmtBytes(buf.length) + ')');
  }

  // Prepare the bytes we'll actually transmit: gzip if it's enabled, available, and a win.
  async function prepareXfer() {
    const raw = curFile.raw;
    let bytes = raw, flags = 0;
    if ($('compress').checked && COMPRESSION_OK) {
      try { const gz = await gzip(raw); if (gz.length < raw.length) { bytes = gz; flags = 1; } } catch (e) {}
    }
    return { bytes, flags };
  }

  // effective B/s (incl. overhead) and inter-frame gap, per engine
  const RATE = { NORMAL: 10.0, FAST: 14.6, FASTEST: 27.1, TURBO: 208 };
  const gapForEngine = () => (curEngine === 'turbo' ? 0.05 : GAP_SEC);
  const effRate = () => (curEngine === 'turbo' ? RATE.TURBO : RATE[curSpeed]);

  // engine selector (Turbo = fast multi-tone modem, Safe = ggwave)
  $('engineSeg').querySelectorAll('button').forEach(b => {
    b.onclick = () => {
      $('engineSeg').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', 'false'));
      b.setAttribute('aria-pressed', 'true');
      curEngine = b.dataset.engine;
      $('safeOpts').style.display = curEngine === 'safe' ? '' : 'none';
      $('enginePill').textContent = curEngine === 'turbo' ? '~250 B/s' : 'robust';
      refreshEta();
    };
  });
  // speed selector (Safe only)
  $('speedSeg').querySelectorAll('button').forEach(b => {
    b.onclick = () => {
      $('speedSeg').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', 'false'));
      b.setAttribute('aria-pressed', 'true');
      curSpeed = b.dataset.speed;
      refreshEta();
    };
  });
  $('ultra').onchange = refreshEta;
  $('compress').onchange = () => { if (curFile) curFile.xfer = null; refreshEta(); };

  // Rough per-pass ETA. Compresses first (if enabled) so the chunk count is exact.
  let etaToken = 0;
  async function refreshEta() {
    if (!curFile) return;
    const mine = ++etaToken;
    const xfer = await prepareXfer();
    if (mine !== etaToken || !curFile) return; // a newer call superseded this one
    curFile.xfer = xfer;
    const total = Math.max(1, Math.ceil(xfer.bytes.length / CHUNK_DATA));
    const passSec = xfer.bytes.length / effRate() + total * gapForEngine();
    const from = (xfer.flags & 1) ? ' (from ' + fmtBytes(curFile.raw.length) + ')' : '';
    $('fSub').textContent = fmtBytes(xfer.bytes.length) + from + ' · ' + total + ' chunk' + (total > 1 ? 's' : '') +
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

    // prepare the bytes we'll actually transmit (compress if applicable)
    const xfer = curFile.xfer || await prepareXfer();
    curFile.xfer = xfer;
    const bytes = xfer.bytes, flags = xfer.flags;

    sending = true;
    const btn = $('btnSend');
    btn.classList.add('stop');
    btn.innerHTML = '⏹ Stop';
    $('sendProg').classList.add('show');
    $('eqSend').classList.add('live');

    const total = Math.max(1, Math.ceil(bytes.length / CHUNK_DATA));
    const sid = randSid();
    const engine = curEngine;
    const gapSec = gapForEngine();
    const manifest = buildManifest({ sid, totalChunks: total, xferSize: bytes.length, crc: crc32(bytes), flags, name: curFile.name });

    // engine-specific encoder: ggwave (safe) or the Turbo multi-tone modem
    let proto = null, ggVol = 0, turboAmp = 0;
    if (engine === 'safe') { proto = protocolId(curSpeed, $('ultra').checked); ggVol = parseInt($('vol').value, 10); }
    else { turboAmp = Math.max(0.3, Math.min(0.97, parseInt($('vol').value, 10) / 30)); }
    const encodeFrameAudio = (payload) =>
      engine === 'safe' ? encodeToFloat32(payload, proto, ggVol) : Turbo.encodeFrame(payload, sampleRate, turboAmp);

    const tag = engine === 'turbo' ? 'turbo' : (curSpeed.toLowerCase() + ($('ultra').checked ? ' · silent' : ''));
    logTo(sendLog, 'Transmitting "' + curFile.name + '" · ' + total + ' chunks · ' + tag + ((flags & 1) ? ' · gzip' : ''));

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
      try { wave = encodeFrameAudio(payload); }
      catch (err) { logTo(sendLog, 'Encode error: ' + err.message); stopSend(); return; }

      const ab = audioCtx.createBuffer(1, wave.length, sampleRate);
      ab.getChannelData(0).set(wave);
      const src = audioCtx.createBufferSource();
      src.buffer = ab;
      src.connect(audioCtx.destination);
      curSource = src;

      // progress reflects coverage within the current pass
      if (item.kind === 'D') {
        const pct = Math.round(((item.i + 1) / total) * 100);
        $('sendBar').style.width = pct + '%';
        $('sendPct').textContent = pct + '%';
      }
      $('sendStat').textContent = 'Pass ' + pass + ' · ' + label;

      src.onended = () => { if (sending) setTimeout(playNext, gapSec * 1000); };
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
  let micStream = null, micSource = null, processor = null, turboDec = null;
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

    // run BOTH decoders so the receiver auto-detects whichever engine the sender used
    turboDec = Turbo.createDecoder(sampleRate, (payload) => handleFrame(payload));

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

      // ggwave (Safe) path
      try { const payload = decodeBlock(input); if (payload) handleFrame(payload); } catch (err) {}
      // Turbo path (the modem buffers internally)
      if (turboDec) { try { turboDec.push(input); } catch (err) {} }
    };
    micSource.connect(processor);
    processor.connect(audioCtx.destination); // required for the callback to fire; we emit no output
  }

  function stopRecv() {
    listening = false;
    if (processor) { processor.disconnect(); processor.onaudioprocess = null; processor = null; }
    if (micSource) { micSource.disconnect(); micSource = null; }
    if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
    turboDec = null;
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
        logTo(recvLog, 'Incoming: "' + f.name + '" · ' + fmtBytes(f.xferSize) + ' · ' + f.totalChunks + ' chunks');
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
      $('rSub').textContent = fmtBytes(m.xferSize) + ' · receiving over sound';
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
    const out = new Uint8Array(m.xferSize);
    for (let i = 0; i < m.totalChunks; i++) {
      const c = s.chunks.get(i);
      if (!c) return; // not actually complete
      out.set(c.subarray(0, Math.min(c.length, m.xferSize - i * m.chunkSize)), i * m.chunkSize);
    }
    if (crc32(out) !== m.crc) {
      // Each frame is integrity-checked, so this is rare. Drop chunks and re-collect on the next pass.
      logTo(recvLog, '⚠️ Checksum mismatch — re-collecting; keep the sender playing.');
      s.chunks.clear();
      $('recvBar').style.width = '0%';
      $('recvPct').textContent = '0%';
      return;
    }
    s.done = true;
    finalize(m, out);
  }

  async function finalize(m, xferBytes) {
    let fileBytes = xferBytes;
    if (m.flags & 1) {
      try { fileBytes = await gunzip(xferBytes); }
      catch (err) { logTo(recvLog, 'Decompress failed: ' + (err.message || err)); }
    }
    logTo(recvLog, '✅ Complete & verified: ' + m.name);
    showResult(m.name, fileBytes, true);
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

  // =========================================================================
  //  BEAM — a musical pairing chirp (sound) hands off to a WebRTC file transfer.
  //  Sound only carries a 16-bit code (rock-solid); the file flies peer-to-peer.
  // =========================================================================
  const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }] };
  const peerAvailable = () => typeof Peer !== 'undefined';
  const randCode = () => { const a = new Uint8Array(2); crypto.getRandomValues ? crypto.getRandomValues(a) : (a[0] = (Date.now() >> 8) & 255, a[1] = Date.now() & 255); return ((a[0] << 8) | a[1]) || 1; };
  const codeHexOf = (c) => c.toString(16).padStart(4, '0');
  function micErrorMessage(err) {
    if (err && err.name === 'NotAllowedError') return 'Microphone permission denied. Allow mic access and try again.';
    if (location.protocol !== 'https:' && location.hostname !== 'localhost') return 'Microphone needs HTTPS. Open this page over https:// (or localhost).';
    return 'Mic error: ' + (err && err.message || err);
  }

  // ---- mode toggle (Beam vs Sound-only) ----
  let curMode = 'beam';
  function applyMode() {
    const beam = curMode === 'beam';
    document.querySelectorAll('.beamView').forEach(e => { e.hidden = !beam; });
    document.querySelectorAll('.offlineView').forEach(e => { e.hidden = beam; });
  }
  $('modeSeg').querySelectorAll('button').forEach(b => {
    b.onclick = () => {
      $('modeSeg').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', 'false'));
      b.setAttribute('aria-pressed', 'true');
      try { stopSend(); } catch (e) {} try { stopRecv(); } catch (e) {}
      try { stopBeamSend(); } catch (e) {} try { stopBeamListen(); } catch (e) {}
      curMode = b.dataset.mode;
      $('modeHint').textContent = curMode === 'beam'
        ? 'a chirp pairs the devices · the file flies over a direct link'
        : 'pure data-over-sound · fully offline, best for tiny text';
      applyMode();
    };
  });
  applyMode();

  // ---- BEAM SEND ----
  let beamFile = null, beaming = false, beamPeer = null, chirpSrc = null;
  const beamSendLog = $('beamSendLog');
  const bDrop = $('beamDrop'), bFileInput = $('beamFileInput'), bFilebox = $('beamFilebox');
  bDrop.onclick = () => bFileInput.click();
  bFileInput.onchange = (e) => { if (e.target.files[0]) loadBeamFile(e.target.files[0]); };
  ['dragover', 'dragenter'].forEach(ev => bDrop.addEventListener(ev, (e) => { e.preventDefault(); bDrop.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => bDrop.addEventListener(ev, (e) => { e.preventDefault(); bDrop.classList.remove('drag'); }));
  bDrop.addEventListener('drop', (e) => { if (e.dataTransfer.files[0]) loadBeamFile(e.dataTransfer.files[0]); });
  $('beamFClear').onclick = () => { beamFile = null; bFilebox.classList.remove('show'); bDrop.style.display = ''; $('btnBeamSend').disabled = true; };

  function loadBeamFile(file) {
    beamFile = file;
    $('beamFName').textContent = file.name;
    $('beamFSub').textContent = fmtBytes(file.size);
    bFilebox.classList.add('show'); bDrop.style.display = 'none';
    $('btnBeamSend').disabled = false;
    logTo(beamSendLog, 'Ready to beam ' + file.name + ' (' + fmtBytes(file.size) + ')');
  }

  $('btnBeamSend').onclick = () => beaming ? stopBeamSend() : startBeamSend();

  async function startBeamSend() {
    if (!beamFile) return;
    try { await ensureAudio(); } catch (err) { logTo(beamSendLog, 'Audio error: ' + err.message); return; }
    if (!peerAvailable()) { $('beamSendStat').textContent = '⚠️ Pairing library failed to load (need internet).'; $('beamSendProg').classList.add('show'); return; }
    beaming = true;
    const btn = $('btnBeamSend'); btn.classList.add('stop'); btn.innerHTML = '⏹ Stop';
    $('beamSendProg').classList.add('show');
    beamAttempt(0);
  }

  function beamAttempt(tries) {
    if (!beaming) return;
    const code = randCode(), hex = codeHexOf(code);
    beamPeer = new Peer('chrpy-' + hex, { config: ICE });
    beamPeer.on('open', () => { logTo(beamSendLog, 'Pairing as chrpy-' + hex + ' — playing chirp'); startChirp(code); $('beamSendStat').textContent = '🎵 Playing the pairing chirp — hold near the other device…'; });
    beamPeer.on('connection', (conn) => {
      stopChirp();
      $('beamSendStat').textContent = '🤝 Device found — connecting…';
      conn.on('open', () => beamSendFile(conn));
      conn.on('error', (e) => logTo(beamSendLog, 'Link error: ' + (e.type || e)));
    });
    beamPeer.on('error', (e) => {
      if (e.type === 'unavailable-id' && tries < 6) { try { beamPeer.destroy(); } catch (x) {} beamAttempt(tries + 1); return; }
      logTo(beamSendLog, 'Pairing error: ' + e.type);
      if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) {
        $('beamSendStat').textContent = '⚠️ Couldn’t reach the pairing server — check the internet.';
        stopBeamSend();
      }
    });
  }

  function startChirp(code) {
    const phrase = Tune.encodeCode(code, sampleRate, 0.9);
    const gapN = Math.round(0.4 * sampleRate);
    const data = new Float32Array(phrase.length + gapN); data.set(phrase, 0);
    const ab = audioCtx.createBuffer(1, data.length, sampleRate); ab.getChannelData(0).set(data);
    const src = audioCtx.createBufferSource(); src.buffer = ab; src.loop = true; src.connect(audioCtx.destination); src.start();
    chirpSrc = src; $('eqBeamSend').classList.add('live');
  }
  function stopChirp() { if (chirpSrc) { try { chirpSrc.stop(); } catch (e) {} chirpSrc = null; } $('eqBeamSend').classList.remove('live'); }

  function beamBackpressure(conn) {
    return new Promise((res) => {
      const dc = conn.dataChannel;
      if (!dc) { setTimeout(res, 0); return; }
      const tick = () => { if (!beaming || dc.bufferedAmount < (1 << 20)) res(); else setTimeout(tick, 25); };
      tick();
    });
  }

  async function beamSendFile(conn) {
    const size = beamFile.size, CH = 16384;
    $('beamSendStat').textContent = 'Sending…';
    try {
      conn.send({ kind: 'meta', name: beamFile.name, size, mime: beamFile.type || '' });
      let sent = 0;
      for (let off = 0; off < size && beaming; off += CH) {
        const u = new Uint8Array(await beamFile.slice(off, Math.min(off + CH, size)).arrayBuffer());
        conn.send({ kind: 'chunk', buf: u });
        sent += u.length;
        const pct = size ? Math.round(sent / size * 100) : 100;
        $('beamSendBar').style.width = pct + '%'; $('beamSendPct').textContent = pct + '%';
        $('beamSendStat').textContent = 'Sending… ' + fmtBytes(sent) + ' / ' + fmtBytes(size);
        await beamBackpressure(conn);
      }
      if (!beaming) return;
      conn.send({ kind: 'done' });
      $('beamSendBar').style.width = '100%'; $('beamSendPct').textContent = '100%';
      $('beamSendStat').textContent = '✅ Sent ' + fmtBytes(size) + '!';
      logTo(beamSendLog, '✅ Sent ' + beamFile.name);
      setTimeout(() => stopBeamSend(true), 2000);
    } catch (err) { logTo(beamSendLog, 'Send failed: ' + (err.message || err)); }
  }

  function stopBeamSend(done) {
    beaming = false; stopChirp();
    if (beamPeer) { try { beamPeer.destroy(); } catch (e) {} beamPeer = null; }
    const btn = $('btnBeamSend'); btn.classList.remove('stop'); btn.innerHTML = '🎵 Play pairing chirp';
    if (!done) $('beamSendStat').textContent = 'Stopped';
  }

  // ---- BEAM RECEIVE ----
  let beamListening = false, pairing = false, recvPeer = null, recvConn = null, incoming = null;
  let bMicStream = null, bMicSrc = null, bProc = null, beamDec = null;
  const beamRecvLog = $('beamRecvLog');

  $('btnBeamRecv').onclick = () => beamListening ? stopBeamListen() : startBeamListen();

  async function startBeamListen() {
    try { await ensureAudio(); } catch (err) { beamRecvError('Audio error: ' + err.message); return; }
    if (!peerAvailable()) { beamRecvError('Pairing library failed to load (need internet).'); return; }
    try {
      bMicStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }, video: false });
    } catch (err) { beamRecvError(micErrorMessage(err)); return; }

    beamListening = true; pairing = false; incoming = null;
    $('beamResult').classList.remove('show');
    const btn = $('btnBeamRecv'); btn.classList.add('stop'); btn.innerHTML = '⏹ Stop listening';
    $('beamRecvLive').classList.add('show'); $('beamRecvProg').classList.add('show');
    $('beamMicState').textContent = 'listening';
    $('beamRName').textContent = 'Listening…'; $('beamRSub').textContent = 'Waiting to hear the pairing chirp';
    $('beamRecvBar').style.width = '0%'; $('beamRecvPct').textContent = ''; $('beamRecvStat').textContent = '';
    logTo(beamRecvLog, 'Listening for a pairing chirp…');
    armMic();
  }

  function armMic() {
    beamDec = Tune.createDecoder(sampleRate, (code) => onHeardCode(code));
    bMicSrc = audioCtx.createMediaStreamSource(bMicStream);
    bProc = (audioCtx.createScriptProcessor || audioCtx.createJavaScriptNode).call(audioCtx, 4096, 1, 1);
    bProc.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      let s = 0; for (let i = 0; i < input.length; i += 16) s += input[i] * input[i];
      $('beamMicBar').style.width = Math.min(100, Math.sqrt(s / (input.length / 16)) * 320) + '%';
      if (beamDec && !pairing) { try { beamDec.push(input); } catch (x) {} }
    };
    bMicSrc.connect(bProc); bProc.connect(audioCtx.destination);
  }
  function disarmMic() {
    if (bProc) { bProc.disconnect(); bProc.onaudioprocess = null; bProc = null; }
    if (bMicSrc) { bMicSrc.disconnect(); bMicSrc = null; }
    beamDec = null; $('beamMicBar').style.width = '0%';
  }

  function onHeardCode(code) {
    if (pairing) return;
    pairing = true;
    const hex = codeHexOf(code);
    logTo(beamRecvLog, '🎶 Heard pairing chirp chrpy-' + hex);
    $('beamMicState').textContent = 'paired';
    $('beamRName').textContent = 'Pairing…'; $('beamRSub').textContent = 'Heard the chirp — connecting…';
    disarmMic();
    recvPeer = new Peer({ config: ICE });
    recvPeer.on('open', () => {
      const conn = recvPeer.connect('chrpy-' + hex, { reliable: true });
      recvConn = conn;
      conn.on('open', () => { $('beamRSub').textContent = 'Connected — receiving…'; });
      conn.on('data', onBeamData);
      conn.on('error', (e) => logTo(beamRecvLog, 'Link error: ' + (e.type || e)));
    });
    recvPeer.on('error', (e) => {
      logTo(beamRecvLog, 'Pairing error: ' + e.type);
      if (e.type === 'peer-unavailable') {
        $('beamRSub').textContent = 'No match for that chirp — still listening…';
        try { recvPeer.destroy(); } catch (x) {} recvPeer = null;
        pairing = false;
        if (beamListening) armMic();
      } else if (['network', 'server-error', 'socket-error'].includes(e.type)) {
        beamRecvError('Couldn’t reach the pairing server — check the internet.');
        stopBeamListen();
      }
    });
  }

  function onBeamData(d) {
    if (!d) return;
    if (d.kind === 'meta') {
      incoming = { name: d.name, size: d.size, mime: d.mime, parts: [], got: 0 };
      $('beamRName').textContent = d.name;
      $('beamRSub').textContent = fmtBytes(d.size) + ' · over a direct link';
      $('beamRecvStat').textContent = '0 / ' + fmtBytes(d.size);
    } else if (d.kind === 'chunk') {
      if (!incoming) return;
      const u = d.buf instanceof Uint8Array ? d.buf : new Uint8Array(d.buf);
      incoming.parts.push(u); incoming.got += u.length;
      const pct = incoming.size ? Math.round(incoming.got / incoming.size * 100) : 0;
      $('beamRecvBar').style.width = pct + '%'; $('beamRecvPct').textContent = pct + '%';
      $('beamRecvStat').textContent = fmtBytes(incoming.got) + ' / ' + fmtBytes(incoming.size);
    } else if (d.kind === 'done') {
      finishBeamRecv();
    }
  }

  function finishBeamRecv() {
    if (!incoming) return;
    const out = new Uint8Array(incoming.got); let o = 0;
    for (const p of incoming.parts) { out.set(p, o); o += p.length; }
    logTo(beamRecvLog, '✅ Received ' + incoming.name + ' (' + fmtBytes(out.length) + ')');
    showBeamResult(incoming.name, out);
    beamListening = false;
    const btn = $('btnBeamRecv'); btn.classList.remove('stop'); btn.innerHTML = '🎤 Listen for a chirp';
    $('beamMicState').textContent = 'done';
    setTimeout(() => { try { recvConn && recvConn.close(); } catch (e) {} try { recvPeer && recvPeer.destroy(); } catch (e) {} recvConn = null; recvPeer = null; }, 1200);
  }

  function stopBeamListen() {
    beamListening = false;
    disarmMic();
    if (bMicStream) { bMicStream.getTracks().forEach(t => t.stop()); bMicStream = null; }
    if (recvPeer && !recvConn) { try { recvPeer.destroy(); } catch (e) {} recvPeer = null; }
    const btn = $('btnBeamRecv'); btn.classList.remove('stop'); btn.innerHTML = '🎤 Listen for a chirp';
    if (!recvConn) { $('beamMicState').textContent = 'off'; $('beamRName').textContent = 'Listening…'; $('beamRSub').textContent = 'Waiting to hear the pairing chirp'; }
    logTo(beamRecvLog, 'Stopped.');
  }

  function showBeamResult(name, bytes) {
    const box = $('beamResult');
    const type = mimeFor(name);
    const blob = new Blob([bytes], { type });
    const url = URL.createObjectURL(blob);
    let preview = '';
    if (type.startsWith('image/')) preview = '<div class="preview"><img src="' + url + '" alt="received image" /></div>';
    else if (type.startsWith('text/') || type === 'application/json') {
      let txt = ''; try { txt = new TextDecoder().decode(bytes.subarray(0, 4000)); } catch (e) {}
      preview = '<div class="preview"><pre></pre></div>';
      setTimeout(() => { const pre = box.querySelector('pre'); if (pre) pre.textContent = txt; }, 0);
    }
    box.innerHTML =
      '<div class="resultcard"><div class="ttl">✅ File received</div>' +
      '<div class="sub">' + escapeHtml(name) + ' · ' + fmtBytes(bytes.length) + '</div>' + preview +
      '<a class="dl" href="' + url + '" download="' + escapeAttr(name) + '">⬇️ Save “' + escapeHtml(name) + '”</a></div>';
    box.classList.add('show');
  }
  function beamRecvError(msg) {
    const box = $('beamResult');
    box.innerHTML = '<div class="resultcard bad"><div class="ttl">⚠️ Couldn’t receive</div><div class="sub">' + escapeHtml(msg) + '</div></div>';
    box.classList.add('show');
  }

  // ---- keep screen awake while transferring (best effort) -----------------
  let wakeLock = null;
  async function requestWake() { try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {} }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (sending || listening || beaming || beamListening)) requestWake(); });
  ['btnSend', 'btnRecv', 'btnBeamSend', 'btnBeamRecv'].forEach(id => $(id).addEventListener('click', requestWake));

})();
