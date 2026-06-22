#!/usr/bin/env python3
"""
Tiny static server for Chirpy — for local testing.

  python3 serve.py            # http://localhost:8000  (mic works: localhost is a secure context)
  python3 serve.py --https    # https on your LAN IP, self-signed cert (needed for the iPhone's mic)
  python3 serve.py --port 9000

The iPhone's microphone only works over HTTPS or localhost. For LAN testing use --https and
trust the cert on the phone (Settings ▸ General ▸ VPN & Device Management / Certificate Trust).
The easiest path for two real devices, though, is hosting on GitHub Pages (see README) — then both
just open the same https:// URL.
"""
import argparse, http.server, ssl, socket, subprocess, os, sys

ROOT = os.path.dirname(os.path.abspath(__file__))


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"
    finally:
        s.close()


def ensure_cert():
    cert, key = os.path.join(ROOT, "chirpy-cert.pem"), os.path.join(ROOT, "chirpy-key.pem")
    if os.path.exists(cert) and os.path.exists(key):
        return cert, key
    ip = lan_ip()
    print(f"Generating a self-signed cert for {ip} …")
    subprocess.run([
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", key, "-out", cert, "-days", "825",
        "-subj", "/CN=chirpy.local",
        "-addext", f"subjectAltName=IP:{ip},DNS:localhost",
    ], check=True)
    return cert, key


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--https", action="store_true")
    args = ap.parse_args()

    os.chdir(ROOT)
    handler = http.server.SimpleHTTPRequestHandler
    httpd = http.server.ThreadingHTTPServer(("0.0.0.0", args.port), handler)

    if args.https:
        cert, key = ensure_cert()
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
        scheme = "https"
    else:
        scheme = "http"

    ip = lan_ip()
    print("\n  Chirpy is serving:\n")
    print(f"    On this Mac:   {scheme}://localhost:{args.port}")
    print(f"    On your LAN:   {scheme}://{ip}:{args.port}   (open this on the iPhone)")
    if not args.https:
        print("\n  Note: the iPhone's mic needs HTTPS — re-run with --https for the LAN URL,")
        print("        or host on GitHub Pages (see README).")
    print("\n  Ctrl-C to stop.\n")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye 🐦")
        sys.exit(0)


if __name__ == "__main__":
    main()
