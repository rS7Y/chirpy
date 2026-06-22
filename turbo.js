/* Chirpy Turbo — a fast, robustness-first acoustic modem.
 *
 * Physical layer: non-coherent grouped-MFSK over many parallel tones (an OFDM-ish scheme).
 *   - The audible band F_LO..F_HI is divided into tones spaced TONE_DF apart.
 *   - Tones are grouped in fours; within each group exactly ONE tone is played per symbol.
 *     The receiver picks the loudest tone in each group (argmax) -> 2 bits/group. Because it's
 *     a *relative* decision inside a group, it's immune to the speaker/mic frequency response
 *     and to overall volume — the things that break amplitude-threshold schemes.
 *   - Each frame begins with a linear chirp preamble; the receiver finds it by matched filter,
 *     so every frame re-syncs and cross-device clock drift can't accumulate.
 *   - Detection uses the Goertzel algorithm at absolute frequencies, so a receiver running at
 *     44.1 kHz decodes a 48 kHz transmitter just fine.
 *
 * Throughput at the default config (48 bits/symbol, ~24 ms/symbol) ~= 250 B/s raw,
 * roughly 8-10x ggwave's fastest audible mode.
 *
 * The modem only moves opaque byte frames; Chirpy's existing manifest/chunk/CRC32 protocol
 * rides on top unchanged. A frame here is [MAGIC, len, payload..., crc16] and is dropped if the
 * CRC fails — the upper layer's looping resend recovers anything lost.
 *
 * Works in Node (module.exports) and the browser (window.Turbo). No DOM dependencies.
 */
(function (global) {
  'use strict';

  // ---- configuration (durations in SECONDS; sample counts derived per-device) ----
  const F_LO = 1500;                 // Hz, low edge of the band
  const F_HI = 10500;                // Hz, high edge
  const REF_SR = 48000;              // reference rate the timing grid is defined against
  const SYM_N0 = 1024;               // symbol length at REF_SR (=> ~21.3 ms)
  const GUARD_N0 = 160;              // inter-symbol guard at REF_SR (=> ~3.3 ms)
  const CHIRP_N0 = 1024;             // preamble sweep length at REF_SR
  const SYM_SEC = SYM_N0 / REF_SR;
  const GUARD_SEC = GUARD_N0 / REF_SR;
  const CHIRP_SEC = CHIRP_N0 / REF_SR;
  const GROUP = 4;                   // tones per group; argmax -> log2(4)=2 bits
  const BITS_PER_GROUP = 2;
  const TONE_DF = 2 * (REF_SR / SYM_N0); // 93.75 Hz spacing (every other FFT bin)
  const MAGIC = 0xA5;
  const CORR_THRESH = 0.45;          // matched-filter normalized-correlation gate
  const MAX_PAYLOAD = 255;           // 1-byte length field

  // tone frequency table, trimmed to a whole number of groups
  const TONES = (() => {
    const fs = [];
    for (let f = F_LO; f <= F_HI + 1e-6; f += TONE_DF) fs.push(f);
    return fs.slice(0, Math.floor(fs.length / GROUP) * GROUP);
  })();
  const NGROUPS = TONES.length / GROUP;
  const BITS_PER_SYM = NGROUPS * BITS_PER_GROUP;
  // deterministic per-tone phase offsets to lower peak-to-average ratio (less clipping)
  const PHASE = TONES.map((_, i) => (i * 0.6180339887 * 2 * Math.PI) % (2 * Math.PI));

  // ---- small utilities ----
  function crc16(bytes, n) {
    n = (n == null) ? bytes.length : n;
    let c = 0xFFFF;
    for (let i = 0; i < n; i++) {
      c ^= bytes[i] << 8;
      for (let k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF;
    }
    return c & 0xFFFF;
  }
  function bytesToBits(bytes) {
    const bits = new Uint8Array(bytes.length * 8);
    for (let i = 0; i < bytes.length; i++)
      for (let b = 0; b < 8; b++) bits[i * 8 + b] = (bytes[i] >> (7 - b)) & 1;
    return bits;
  }
  const samplesFor = (sec, SR) => Math.round(sec * SR);

  // ---- transmit ----
  function buildFrameBytes(payload) {
    if (payload.length > MAX_PAYLOAD) throw new Error('turbo frame payload too large');
    const f = new Uint8Array(2 + payload.length + 2);
    f[0] = MAGIC; f[1] = payload.length & 0xff; f.set(payload, 2);
    const c = crc16(f, 2 + payload.length);
    f[2 + payload.length] = (c >> 8) & 0xff;
    f[3 + payload.length] = c & 0xff;
    return f;
  }

  function refChirp(SR) {
    const n = samplesFor(CHIRP_SEC, SR);
    const out = new Float32Array(n);
    const dur = n / SR, k = (F_HI - F_LO) / dur;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      out[i] = Math.sin(2 * Math.PI * (F_LO * t + 0.5 * k * t * t));
    }
    return out;
  }

  function taper(buf, start, len) {
    const edge = Math.max(8, Math.round(len * 0.06));
    for (let i = 0; i < edge; i++) {
      const w = 0.5 - 0.5 * Math.cos(Math.PI * i / edge);
      buf[start + i] *= w; buf[start + len - 1 - i] *= w;
    }
  }

  // Encode one byte-frame to a Float32 waveform at sample rate SR.
  function encodeFrame(payload, SR, volume) {
    SR = SR || 48000; volume = (volume == null) ? 0.9 : volume;
    const frame = buildFrameBytes(payload);
    const bits = bytesToBits(frame);
    const nsym = Math.ceil(bits.length / BITS_PER_SYM);
    const symN = samplesFor(SYM_SEC, SR), guardN = samplesFor(GUARD_SEC, SR), chirpN = samplesFor(CHIRP_SEC, SR);
    const out = new Float32Array(chirpN + guardN + nsym * (symN + guardN));

    // preamble chirp
    const chirp = refChirp(SR);
    for (let i = 0; i < chirpN; i++) out[i] = chirp[i] * volume;
    taper(out, 0, chirpN);

    let pos = chirpN + guardN;
    for (let s = 0; s < nsym; s++) {
      const active = [];
      for (let g = 0; g < NGROUPS; g++) {
        const base = s * BITS_PER_SYM + g * BITS_PER_GROUP;
        let v = 0;
        for (let b = 0; b < BITS_PER_GROUP; b++) v = (v << 1) | (base + b < bits.length ? bits[base + b] : 0);
        active.push(g * GROUP + v);
      }
      // synthesize the symbol, then peak-normalize (argmax RX is amplitude-agnostic)
      let peak = 0;
      for (let i = 0; i < symN; i++) {
        const t = i / SR; let v = 0;
        for (const ti of active) v += Math.sin(2 * Math.PI * TONES[ti] * t + PHASE[ti]);
        out[pos + i] = v;
        const a = v < 0 ? -v : v; if (a > peak) peak = a;
      }
      const g = (peak > 0 ? volume / peak : 0);
      for (let i = 0; i < symN; i++) out[pos + i] *= g;
      taper(out, pos, symN);
      pos += symN + guardN;
    }
    return out;
  }

  // ---- receive primitives ----
  // Goertzel magnitude of `freq` over samples[start..start+N).
  function goertzel(samples, start, N, freq, SR) {
    const w = 2 * Math.PI * freq / SR, cw = Math.cos(w), sw = Math.sin(w), coeff = 2 * cw;
    let s1 = 0, s2 = 0;
    for (let i = 0; i < N; i++) { const s0 = samples[start + i] + coeff * s1 - s2; s2 = s1; s1 = s0; }
    const re = s1 - s2 * cw, im = s2 * sw;
    return Math.sqrt(re * re + im * im);
  }

  // Decode the BITS_PER_SYM bits of the symbol whose window starts at `start`.
  function decodeSymbol(samples, start, symN, SR, outBits, bitOff) {
    for (let g = 0; g < NGROUPS; g++) {
      let best = -1, bestMag = -1;
      for (let m = 0; m < GROUP; m++) {
        const mag = goertzel(samples, start, symN, TONES[g * GROUP + m], SR);
        if (mag > bestMag) { bestMag = mag; best = m; }
      }
      outBits[bitOff + g * BITS_PER_GROUP] = (best >> 1) & 1;
      outBits[bitOff + g * BITS_PER_GROUP + 1] = best & 1;
    }
  }

  // Try to decode a frame assuming the chirp starts at sample `cstart`.
  // Returns {payload, endSample} on success, {wait:true} if more samples are needed,
  // or null if this is not a valid frame here (advance past it).
  function decodeFrameAt(samples, cstart, SR) {
    const symN = samplesFor(SYM_SEC, SR), guardN = samplesFor(GUARD_SEC, SR), chirpN = samplesFor(CHIRP_SEC, SR);
    const step = symN + guardN;
    const sym0 = cstart + chirpN + guardN;
    const need = (sIdx) => sym0 + sIdx * step + symN;
    if (need(0) > samples.length) return { wait: true };  // can't even read symbol 0 yet

    // symbol 0 -> MAGIC + length
    const bits0 = new Uint8Array(BITS_PER_SYM);
    decodeSymbol(samples, sym0, symN, SR, bits0, 0);
    const byte = (bits, o) => { let v = 0; for (let b = 0; b < 8; b++) v = (v << 1) | bits[o + b]; return v; };
    if (byte(bits0, 0) !== MAGIC) return null;            // not our frame -> advance
    const len = byte(bits0, 8);
    const frameBytes = 2 + len + 2;
    const nsym = Math.ceil(frameBytes * 8 / BITS_PER_SYM);
    if (need(nsym - 1) > samples.length) return { wait: true }; // real frame, need more samples

    const bits = new Uint8Array(nsym * BITS_PER_SYM);
    bits.set(bits0, 0);
    for (let s = 1; s < nsym; s++) decodeSymbol(samples, sym0 + s * step, symN, SR, bits, s * BITS_PER_SYM);

    const frame = new Uint8Array(frameBytes);
    for (let i = 0; i < frameBytes; i++) frame[i] = byte(bits, i * 8);
    const got = (frame[frameBytes - 2] << 8) | frame[frameBytes - 1];
    if (crc16(frame, 2 + len) !== got) return null;       // CRC fail -> advance
    return { payload: frame.subarray(2, 2 + len).slice(), endSample: need(nsym - 1) };
  }

  // Normalized matched-filter correlation of the chirp at every offset in [from,to).
  // Returns the offset of the strongest correlation peak >= threshold, or -1.
  function findChirp(samples, ref, refEnergy, from, to, SR) {
    const n = ref.length;
    let bestOff = -1, bestVal = CORR_THRESH;
    for (let o = from; o + n <= to; o++) {
      let dot = 0, en = 0;
      for (let i = 0; i < n; i++) { const x = samples[o + i]; dot += x * ref[i]; en += x * x; }
      if (en < 1e-9) continue;
      const corr = dot / (Math.sqrt(en) * refEnergy);
      if (corr > bestVal) { bestVal = corr; bestOff = o; }
    }
    return bestOff;
  }

  // One-shot decode of a whole signal -> array of payload Uint8Arrays (for tests / offline).
  function decodeSignal(samples, SR) {
    SR = SR || 48000;
    const ref = refChirp(SR);
    let refE = 0; for (let i = 0; i < ref.length; i++) refE += ref[i] * ref[i]; refE = Math.sqrt(refE) || 1;
    const chirpN = ref.length, symN = samplesFor(SYM_SEC, SR), guardN = samplesFor(GUARD_SEC, SR);
    const out = [];
    let pos = 0;
    while (pos + chirpN <= samples.length) {
      // search a window for the next chirp
      const winEnd = Math.min(samples.length, pos + chirpN + symN + guardN);
      const off = findChirp(samples, ref, refE, pos, winEnd, SR);
      if (off < 0) { pos += Math.floor(chirpN / 2); continue; }
      const res = decodeFrameAt(samples, off, SR);
      if (res && res.payload) { out.push(res.payload); pos = res.endSample + guardN; }
      else if (res && res.wait) { break; } // truncated trailing frame
      else { pos = off + Math.floor(chirpN / 2); }
    }
    return out;
  }

  // ---- streaming decoder for the browser mic path ----
  // Feed Float32 blocks via push(); get payloads via the onPayload callback.
  function createDecoder(SR, onPayload) {
    SR = SR || 48000;
    const ref = refChirp(SR);
    let refE = 0; for (let i = 0; i < ref.length; i++) refE += ref[i] * ref[i]; refE = Math.sqrt(refE) || 1;
    const chirpN = ref.length, symN = samplesFor(SYM_SEC, SR), guardN = samplesFor(GUARD_SEC, SR);
    let buf = new Float32Array(0);
    let consumed = 0;     // absolute index of buf[0]
    let scanned = 0;      // absolute index up to which we've searched for chirps

    function push(block) {
      const nb = new Float32Array(buf.length + block.length);
      nb.set(buf, 0); nb.set(block, buf.length); buf = nb;

      const localEnd = buf.length;
      let o = Math.max(0, scanned - consumed);
      let waitAt = -1;
      while (o + chirpN <= localEnd) {
        const winEnd = Math.min(localEnd, o + chirpN + symN + guardN);
        const off = findChirp(buf, ref, refE, o, winEnd, SR);
        if (off < 0) { o = winEnd - chirpN + 1; continue; }
        const res = decodeFrameAt(buf, off, SR);
        if (res && res.payload) { try { onPayload(res.payload); } catch (e) {} o = res.endSample + guardN; }
        else if (res && res.wait) { waitAt = off; break; } // resume from this chirp once more arrives
        else { o = off + Math.floor(chirpN / 2); }          // false peak / CRC fail
      }

      // resume point for next push: the waiting chirp, else just behind the scan frontier
      const resume = waitAt >= 0 ? waitAt : Math.max(0, o);
      scanned = consumed + resume;
      // trim processed history, retaining a tail that covers an in-progress frame
      const keep = Math.max(0, resume - (symN + guardN));
      if (keep > 0) { buf = buf.slice(keep); consumed += keep; }
    }
    return { push };
  }

  const Turbo = {
    encodeFrame, decodeSignal, createDecoder,
    info: { F_LO, F_HI, TONES: TONES.length, NGROUPS, BITS_PER_SYM, SYM_SEC, GUARD_SEC, CHIRP_SEC, MAX_PAYLOAD,
            bytesPerSec: () => +(BITS_PER_SYM / 8 / (SYM_SEC + GUARD_SEC)).toFixed(1) },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = Turbo;
  else global.Turbo = Turbo;
})(typeof self !== 'undefined' ? self : this);
