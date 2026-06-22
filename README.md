# 🐦 Chirpy — send files between your Mac and iPhone over sound

Chirpy turns a file into a series of audio "chirps" that play out of one device's speaker
and are decoded by the other device's microphone. No Wi-Fi pairing, no Bluetooth, no cables,
no accounts — just sound. It runs entirely in the browser (Safari/Chrome) on **both** the Mac
and the iPhone, and works offline once the page has loaded.

Chirpy ships **two acoustic engines**, and the receiver auto-detects whichever one the sender used:

- **⚡ Turbo** (default) — a custom parallel multi-tone OFDM-style modem (`turbo.js`): ~96 tones
  carrying 48 bits per ~24 ms symbol via non-coherent grouped-MFSK, with a per-frame chirp
  preamble for sync. ~**250 B/s**, roughly **8× faster** than ggwave, and engineered to tolerate
  noise, the Mac↔iPhone clock mismatch, different sample rates (48k vs 44.1k), and speaker rolloff.
- **🛡️ Safe** — [**ggwave**](https://github.com/ggerganov/ggwave) (FSK + Reed–Solomon),
  vendored as a single self-contained file (`ggwave.js`, WASM embedded). Slower but extremely robust.

On top of either, Chirpy **gzip-compresses** the file first (when it helps), so text/JSON/configs
fly several times faster again.

---

## ⚠️ Read this first: speed

Data-over-sound is **slow** — by physics, not by bug. Real throughput (before compression):

| Engine / speed      | Rate        | 1 KB     | 10 KB     |
|---------------------|-------------|----------|-----------|
| ⚡ **Turbo**         | ~250 B/s    | ~4 s     | ~40 s     |
| 🛡️ ggwave Fastest   | ~27 B/s     | ~38 s    | ~6 min    |
| 🛡️ ggwave Fast      | ~15 B/s     | ~1.1 min | ~11 min   |
| 🛡️ ggwave Normal    | ~10 B/s     | ~1.7 min | ~17 min   |

Compression often shrinks text/JSON by 3–10×, so a 3 KB config can go out in **under a second**
on Turbo. Chirpy is still happiest with **text, links, configs, keys, and small files**. A multi-MB
photo is possible but slow — use AirDrop for those. Chirpy's job is the small stuff, through the air
with nothing but speakers and mics. 🎵

---

## How to use it

1. Open the app on **both** devices (the same URL — see *Hosting* below).
2. On the **sender**: tap **Send → choose a file → Transmit**.
3. On the **receiver**: tap **Receive → Start listening**, and allow microphone access.
4. Put the sender's speaker near the receiver's mic. Keep both screens awake.
5. The sender **loops automatically**; the receiver fills in chunks over repeated passes and
   shows **✅ File received** when done — then it offers a **Save** button. Tap **Stop** on the sender.

Tips for a clean transfer:
- Quiet room, devices close together, volume up.
- **⚡ Turbo** is the default and ~8× faster — keep it unless a transfer won't finish, then switch
  to **🛡️ Safe** (and drop its speed to Normal) for maximum robustness.
- Leave **🗜️ Compress** on; it's a free win for text/JSON/configs.
- **🔇 Silent (ultrasound)** (Safe engine) sends near-inaudible ~19 kHz tones — fun, but less
  reliable and hardware-dependent.
- The receiver runs **both** engines at once and auto-detects, so you never have to match settings.

---

## Hosting (so both devices can open it)

The **receiver needs the microphone**, and browsers only allow mic access over **HTTPS** or
**localhost**. So a plain `http://192.168.x.x` LAN address won't work for the iPhone. Two options:

### Option A — GitHub Pages (recommended, free HTTPS)
Both devices just open one `https://…github.io/chirpy/` URL.

```bash
cd chirpy
git init && git add -A && git commit -m "Chirpy"
gh repo create chirpy --public --source=. --push     # needs the GitHub CLI, logged in
gh api -X POST repos/{owner}/chirpy/pages -f source[branch]=main -f source[path]=/   # enable Pages
```
Wait ~1 minute, then open `https://<your-username>.github.io/chirpy/` on both devices.
(You can also enable Pages in the repo's **Settings ▸ Pages**.)

### Option B — Local server on the Mac (offline / no GitHub)
```bash
python3 serve.py --https      # serves HTTPS on your LAN with a self-signed cert
```
Open the printed `https://<lan-ip>:8000` URL on the iPhone and trust the self-signed cert
(Settings ▸ General ▸ VPN & Device Management, and Certificate Trust Settings). The Mac can use
`https://localhost:8000` directly. Plain `python3 serve.py` (HTTP) is fine for Mac-only testing.

---

## Files

| File         | What it is |
|--------------|------------|
| `index.html` | UI (Send / Receive tabs, all styling) |
| `app.js`     | The whole app: chunking protocol, engine glue, compression, audio, UI logic |
| `turbo.js`   | The **⚡ Turbo** modem (multi-tone OFDM-style; encode + streaming decode). Runs in Node + browser |
| `ggwave.js`  | Vendored **🛡️ Safe** engine (WASM embedded, offline) |
| `serve.py`   | Optional local static server (HTTP, or HTTPS for LAN) |

## How it works (the protocol)

Chirpy splits the problem into a **physical layer** (one of two modems) and an engine-agnostic
**transfer protocol** on top.

**Transfer protocol (one-way, no back-channel).** The file is optionally gzipped, then split into
chunks. The sender broadcasts a **manifest frame** (filename, transmitted size, chunk count, a
gzip flag, and a CRC32 of the transmitted bytes) plus **data frames** (`[session id, chunk index,
≤128 bytes]`), then **loops forever**, re-sending the manifest periodically. The receiver collects
frames in any order across repeated passes, fills gaps, verifies the CRC32, decompresses if needed,
and offers the file for download. Because every frame is self-describing and integrity-checked, the
receiver never has to talk back.

**Physical layer — ⚡ Turbo** (`turbo.js`). The audible band (1.5–10.5 kHz) is divided into ~96
tones, grouped in fours. Each symbol plays exactly one tone per group; the receiver picks the
loudest in each group (argmax → 2 bits), which is immune to volume and the speaker/mic frequency
response. Each frame starts with a chirp the receiver locates by matched filter, so every frame
re-syncs and cross-device clock drift can't accumulate. Detection uses the Goertzel algorithm at
absolute frequencies, so a 44.1 kHz receiver decodes a 48 kHz sender fine. A CRC16 guards each
frame; bad frames are dropped and recovered by the loop. Validated in software against additive
noise (down to 6 dB SNR), ±300 ppm clock drift, 48k→44.1k cross-rate, and speaker rolloff.

**Physical layer — 🛡️ Safe** (`ggwave.js`). FSK + Reed–Solomon; each frame ≤140 bytes is
FEC-corrected, so any frame it returns is already trustworthy. Slower, exceptionally robust.

---

Made with 🐦 and a lot of beeping.
