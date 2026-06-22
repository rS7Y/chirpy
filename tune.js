/* Chirpy Tune — a *musical* data-over-sound modem for a tiny pairing code.
 *
 * Unlike the bulk modems, this one only ever carries a 16-bit code (the WebRTC pairing id),
 * so it can afford to be slow, redundant, and pretty. Each symbol is a single note drawn from a
 * C-major pentatonic scale (8 notes) — one note = 3 bits — so a transmission literally sounds like
 * a little melody / birdsong, the way the original Chirp app did. The receiver picks the loudest
 * note per window (argmax, so it's immune to volume and the speaker/mic response), and a per-frame
 * chirp preamble (matched-filter sync) plus a CRC16 make it robust; the sender just repeats the
 * phrase until the receiver pairs.
 *
 * Pentatonic notes are intrinsically consonant, so any code maps to something that sounds nice.
 * Works in Node (module.exports) and the browser (window.Tune).
 */
(function (global) {
  'use strict';

  // C-major pentatonic, ~1.3 octaves — well separated for clean argmax, pleasant, mid-band.
  const NOTES = [523.25, 587.33, 659.25, 783.99, 880.00, 1046.50, 1174.66, 1318.51]; // 8 notes => 3 bits
  const BITS_PER_NOTE = 3;
  const NOTE_SEC = 0.13;
  const GUARD_SEC = 0.035;
  const CHIRP_SEC = 0.06;
  const CHIRP_LO = 500, CHIRP_HI = 1500;
  const MAGIC = 0x5A;
  const CODE_BYTES = 2;                       // 16-bit pairing code
  const FRAME_BYTES = 1 + CODE_BYTES + 2;     // MAGIC + code + crc16
  const NSYM = Math.ceil(FRAME_BYTES * 8 / BITS_PER_NOTE);
  const CORR_THRESH = 0.4;

  function crc16(b, n) {
    n = (n == null) ? b.length : n;
    let c = 0xFFFF;
    for (let i = 0; i < n; i++) { c ^= b[i] << 8; for (let k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF; }
    return c & 0xFFFF;
  }
  const samplesFor = (sec, SR) => Math.round(sec * SR);

  function frameBytes(code) {
    const f = new Uint8Array(FRAME_BYTES);
    f[0] = MAGIC; f[1] = (code >> 8) & 0xff; f[2] = code & 0xff;
    const c = crc16(f, 3); f[3] = (c >> 8) & 0xff; f[4] = c & 0xff;
    return f;
  }
  function bytesToBits(bytes) {
    const bits = new Uint8Array(bytes.length * 8);
    for (let i = 0; i < bytes.length; i++) for (let b = 0; b < 8; b++) bits[i * 8 + b] = (bytes[i] >> (7 - b)) & 1;
    return bits;
  }

  function refChirp(SR) {
    const n = samplesFor(CHIRP_SEC, SR), out = new Float32Array(n), dur = n / SR, k = (CHIRP_HI - CHIRP_LO) / dur;
    for (let i = 0; i < n; i++) { const t = i / SR; out[i] = Math.sin(2 * Math.PI * (CHIRP_LO * t + 0.5 * k * t * t)); }
    return out;
  }
  function envelope(buf, start, len) {
    const e = Math.max(8, Math.round(len * 0.22)); // gentle raised-cosine attack/release => softer, bell-ish
    for (let i = 0; i < e; i++) { const w = 0.5 - 0.5 * Math.cos(Math.PI * i / e); buf[start + i] *= w; buf[start + len - 1 - i] *= w; }
  }

  // Encode one code (0..65535) as a melodic phrase: [chirp][14 notes].
  function encodeCode(code, SR, volume) {
    SR = SR || 48000; volume = (volume == null) ? 0.9 : volume;
    const bits = bytesToBits(frameBytes(code));
    const noteN = samplesFor(NOTE_SEC, SR), guardN = samplesFor(GUARD_SEC, SR), chirpN = samplesFor(CHIRP_SEC, SR);
    const out = new Float32Array(chirpN + guardN + NSYM * (noteN + guardN));

    const chirp = refChirp(SR);
    for (let i = 0; i < chirpN; i++) out[i] = chirp[i] * volume * 0.8;
    envelope(out, 0, chirpN);

    let pos = chirpN + guardN;
    for (let s = 0; s < NSYM; s++) {
      let v = 0;
      for (let b = 0; b < BITS_PER_NOTE; b++) { const bi = s * BITS_PER_NOTE + b; v = (v << 1) | (bi < bits.length ? bits[bi] : 0); }
      const f = NOTES[v];
      for (let i = 0; i < noteN; i++) out[pos + i] = Math.sin(2 * Math.PI * f * i / SR) * volume;
      envelope(out, pos, noteN);
      pos += noteN + guardN;
    }
    return out;
  }

  function goertzel(samples, start, N, freq, SR) {
    const w = 2 * Math.PI * freq / SR, cw = Math.cos(w), sw = Math.sin(w), coeff = 2 * cw;
    let s1 = 0, s2 = 0;
    for (let i = 0; i < N; i++) { const s0 = samples[start + i] + coeff * s1 - s2; s2 = s1; s1 = s0; }
    const re = s1 - s2 * cw, im = s2 * sw; return Math.sqrt(re * re + im * im);
  }
  function noteAt(samples, start, noteN, SR) {
    let best = 0, bestMag = -1;
    for (let n = 0; n < NOTES.length; n++) { const m = goertzel(samples, start, noteN, NOTES[n], SR); if (m > bestMag) { bestMag = m; best = n; } }
    return best;
  }

  function decodeFrameAt(samples, cstart, SR) {
    const noteN = samplesFor(NOTE_SEC, SR), guardN = samplesFor(GUARD_SEC, SR), chirpN = samplesFor(CHIRP_SEC, SR);
    const step = noteN + guardN, sym0 = cstart + chirpN + guardN;
    const end = sym0 + (NSYM - 1) * step + noteN;
    if (end > samples.length) return { wait: true };
    const bits = new Uint8Array(NSYM * BITS_PER_NOTE);
    for (let s = 0; s < NSYM; s++) {
      const v = noteAt(samples, sym0 + s * step, noteN, SR);
      bits[s * BITS_PER_NOTE] = (v >> 2) & 1; bits[s * BITS_PER_NOTE + 1] = (v >> 1) & 1; bits[s * BITS_PER_NOTE + 2] = v & 1;
    }
    const f = new Uint8Array(FRAME_BYTES);
    for (let i = 0; i < FRAME_BYTES; i++) { let b = 0; for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k]; f[i] = b; }
    if (f[0] !== MAGIC) return null;
    const got = (f[3] << 8) | f[4];
    if (crc16(f, 3) !== got) return null;
    return { code: (f[1] << 8) | f[2], endSample: end };
  }

  function findChirp(samples, ref, refE, from, to, SR) {
    const n = ref.length; let bestOff = -1, bestVal = CORR_THRESH;
    for (let o = from; o + n <= to; o++) {
      let dot = 0, en = 0;
      for (let i = 0; i < n; i++) { const x = samples[o + i]; dot += x * ref[i]; en += x * x; }
      if (en < 1e-9) continue;
      const corr = dot / (Math.sqrt(en) * refE);
      if (corr > bestVal) { bestVal = corr; bestOff = o; }
    }
    return bestOff;
  }

  function decodeSignal(samples, SR) {
    SR = SR || 48000;
    const ref = refChirp(SR); let refE = 0; for (let i = 0; i < ref.length; i++) refE += ref[i] * ref[i]; refE = Math.sqrt(refE) || 1;
    const chirpN = ref.length, noteN = samplesFor(NOTE_SEC, SR), guardN = samplesFor(GUARD_SEC, SR);
    const out = []; let pos = 0;
    while (pos + chirpN <= samples.length) {
      const winEnd = Math.min(samples.length, pos + chirpN + noteN + guardN);
      const off = findChirp(samples, ref, refE, pos, winEnd, SR);
      if (off < 0) { pos += Math.floor(chirpN / 2); continue; }
      const res = decodeFrameAt(samples, off, SR);
      if (res && res.code != null) { out.push(res.code); pos = res.endSample + guardN; }
      else if (res && res.wait) break;
      else pos = off + Math.floor(chirpN / 2);
    }
    return out;
  }

  function createDecoder(SR, onCode) {
    SR = SR || 48000;
    const ref = refChirp(SR); let refE = 0; for (let i = 0; i < ref.length; i++) refE += ref[i] * ref[i]; refE = Math.sqrt(refE) || 1;
    const chirpN = ref.length, noteN = samplesFor(NOTE_SEC, SR), guardN = samplesFor(GUARD_SEC, SR);
    let buf = new Float32Array(0), consumed = 0, scanned = 0;
    function push(block) {
      const nb = new Float32Array(buf.length + block.length); nb.set(buf, 0); nb.set(block, buf.length); buf = nb;
      const localEnd = buf.length; let o = Math.max(0, scanned - consumed), waitAt = -1;
      while (o + chirpN <= localEnd) {
        const winEnd = Math.min(localEnd, o + chirpN + noteN + guardN);
        const off = findChirp(buf, ref, refE, o, winEnd, SR);
        if (off < 0) { o = winEnd - chirpN + 1; continue; }
        const res = decodeFrameAt(buf, off, SR);
        if (res && res.code != null) { try { onCode(res.code); } catch (e) {} o = res.endSample + guardN; }
        else if (res && res.wait) { waitAt = off; break; }
        else o = off + Math.floor(chirpN / 2);
      }
      const resume = waitAt >= 0 ? waitAt : Math.max(0, o);
      scanned = consumed + resume;
      const keep = Math.max(0, resume - (noteN + guardN));
      if (keep > 0) { buf = buf.slice(keep); consumed += keep; }
    }
    return { push };
  }

  const Tune = {
    encodeCode, decodeSignal, createDecoder,
    info: { notes: NOTES.length, symbols: NSYM, phraseSec: +(CHIRP_SEC + GUARD_SEC + NSYM * (NOTE_SEC + GUARD_SEC)).toFixed(2) },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = Tune;
  else global.Tune = Tune;
})(typeof self !== 'undefined' ? self : this);
