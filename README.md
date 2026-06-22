# 🐦 Chirpy — send files between your Mac and iPhone over sound

Chirpy turns a file into a series of audio "chirps" that play out of one device's speaker
and are decoded by the other device's microphone. No Wi-Fi pairing, no Bluetooth, no cables,
no accounts — just sound. It runs entirely in the browser (Safari/Chrome) on **both** the Mac
and the iPhone, and works offline once the page has loaded.

It's built on [**ggwave**](https://github.com/ggerganov/ggwave) (FSK modulation + Reed–Solomon
error correction), vendored as a single self-contained file (`ggwave.js`, WASM embedded).

---

## ⚠️ Read this first: speed

Data-over-sound is **slow** — by physics, not by bug. Real throughput:

| Speed     | Rate        | 1 KB      | 10 KB      |
|-----------|-------------|-----------|------------|
| Normal    | ~10 B/s     | ~1.7 min  | ~17 min    |
| Fast      | ~15 B/s     | ~1.1 min  | ~11 min    |
| Fastest   | ~27 B/s     | ~38 s     | ~6 min     |

So Chirpy is great for **text, links, configs, keys, and small files (a few KB)**. A multi-MB
photo is technically possible but will take a long time — use AirDrop for those. Chirpy's job is
the small stuff, sent through the air with nothing but speakers and mics. 🎵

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
- **Fast** is the sweet spot. Drop to **Normal** if a transfer won't complete; try **Fastest** when it's clean.
- **🔇 Silent (ultrasound)** sends near-inaudible ~19 kHz tones — fun, but less reliable and
  hardware-dependent. Use audible if it struggles.
- The receiver auto-detects the speed, so you never have to match settings.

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
| `app.js`     | The whole app: chunking protocol, ggwave glue, audio, UI logic |
| `ggwave.js`  | Vendored data-over-sound engine (WASM embedded, offline) |
| `serve.py`   | Optional local static server (HTTP, or HTTPS for LAN) |

## How it works (the protocol)

Each acoustic **frame** carries ≤140 bytes and is FEC-checked by ggwave, so any frame the
receiver decodes is already trustworthy. On top of that, Chirpy adds tiny framing for a one-way,
no-back-channel transfer:

- **Manifest frame** — filename, total size, chunk count, and a CRC32 of the whole file.
- **Data frames** — `[session id, chunk index, up to 128 bytes]`.

The sender broadcasts the manifest and all data frames, then **loops forever**, re-sending the
manifest periodically. The receiver collects frames in any order across repeated passes, fills
gaps, and once it holds every chunk it verifies the CRC32 and offers the file for download.
Because every frame is self-describing and integrity-checked, the receiver never has to talk back.

---

Made with 🐦 and a lot of beeping.
