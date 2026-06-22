# 🐦 Chirpy — send files between your Mac and iPhone over sound

Chirpy uses **sound** to send files between devices, right in the browser (Safari/Chrome) on both
the Mac and the iPhone. No app install, no pairing menus, no accounts. It has two modes:

### ⚡ Beam (default) — *the way the original Chirp app actually worked*
A short, musical **pairing chirp** (a little melody on a pentatonic scale) carries only a tiny
code over sound. The two devices hear it, find each other, and the **file itself flies over a
direct device-to-device link (WebRTC)** — peer-to-peer, not through a server. This is **fast and
reliable for any file size**, because sound only does the magical hand-wave; the bytes go over the
local network. Both devices need to be online.

### 📻 Sound-only — fully offline, tiny payloads
The whole file is modulated into audio and decoded by the other device's mic. No network at all,
but **slow and best for small text** (a wifi password, a link, a short note). Two engines, and the
receiver auto-detects whichever the sender used:
- **⚡ Turbo** — a custom parallel multi-tone OFDM-style modem (`turbo.js`), ~250 B/s.
- **🛡️ Safe** — [ggwave](https://github.com/ggerganov/ggwave) (FSK + Reed–Solomon), very robust.
Files are gzip-compressed first when it helps.

> **Why two modes?** Pure data-over-sound genuinely can't move a real file reliably on phone
> speakers in a normal room — it's physics. The original Chirp app sidestepped this by only
> chirping a shortcode and moving the file over the network. Beam does the same; Sound-only is the
> purist's offline novelty.

---

## How to use it

### Beam
1. Open the app on **both** devices (same URL — see *Hosting*), both online.
2. **Receiver:** Receive tab → **Listen for a chirp**, allow the mic.
3. **Sender:** Send tab → choose a file → **Play pairing chirp**. Hold the devices close.
4. The receiver hears the melody, pairs automatically, and the file transfers over the direct link
   with a progress bar. Done — tap **Save**.

### Sound-only
Switch the mode toggle to **📻 Sound-only**. Sender picks a file and Transmits (it loops); receiver
listens until it shows ✅. Keep it to small text, devices close, quiet room. (See the in-app notes.)

---

## Hosting (so both devices can open it)

The mic needs a **secure context** (HTTPS or localhost), so a plain `http://192.168.x.x` LAN
address won't grant mic access on the iPhone.

### GitHub Pages (recommended, free HTTPS)
```bash
cd chirpy
git init && git add -A && git commit -m "Chirpy"
gh repo create chirpy --public --source=. --push
gh api -X POST repos/{owner}/chirpy/pages -f source[branch]=main -f source[path]=/
```
Then open `https://<your-username>.github.io/chirpy/` on both devices.

### Local server (for Sound-only / offline testing)
`python3 serve.py --https` serves your LAN over HTTPS with a self-signed cert. (Beam needs internet
for pairing, so Pages is the better host for it.)

---

## Files

| File            | What it is |
|-----------------|------------|
| `index.html`    | UI — Send/Receive tabs, Beam + Sound-only modes, styling |
| `app.js`        | Beam (pairing + WebRTC transfer), the Sound-only protocol, audio, UI logic |
| `tune.js`       | The **musical pairing modem** — a pentatonic melody that carries the 16-bit pairing code |
| `peerjs.min.js` | [PeerJS](https://peerjs.com) — WebRTC data channels + signaling (vendored) |
| `turbo.js`      | Sound-only **⚡ Turbo** modem (multi-tone OFDM-style) |
| `ggwave.js`     | Sound-only **🛡️ Safe** engine (WASM embedded, offline) |
| `serve.py`      | Optional local static server (HTTP, or HTTPS for LAN) |

## How it works

**Beam.** The sender picks a random 16-bit code, becomes a PeerJS peer `chrpy-<code>`, and plays a
looping melody encoding that code (`tune.js`: a chirp-synced sequence of single pentatonic notes —
one note = 3 bits, picked by loudest-note argmax, so it's immune to volume and speaker response;
validated down to 0 dB SNR). The receiver's mic decodes the code, connects to that peer, and the
file streams over a WebRTC data channel as `meta → chunks → done`, reassembled and offered for
download. Sound carries ~16 bits; the file goes peer-to-peer.

**Sound-only.** The file is gzipped, split into chunks, and broadcast as self-describing,
CRC-checked frames (a manifest + data frames) that loop forever; the receiver collects them in any
order across passes, verifies a whole-file CRC32, and decompresses. The physical layer is either
Turbo (non-coherent grouped-MFSK across ~96 tones, chirp sync, Goertzel detection) or ggwave.

---

Made with 🐦, a pentatonic scale, and a lot of beeping.
