# QRcast

Stream your iPhone screen or camera, with microphone audio, to your PC by scanning a QR code. Nothing to install on the phone.

The PC shows a QR code. You scan it with the iPhone, tap **Share screen**, and the phone screen appears in a browser window on the PC, where you can watch it fullscreen or record it.

<p align="center">
  <img src="docs/demo.gif" alt="Demo: the PC shows a QR code, the iPhone taps Share screen, and the PC then mirrors the phone as it goes to the home screen and back" width="100%">
</p>

## How it works

```
 phone browser ── HTTPS: page + pairing ──▶ qrcast (Node, on the PC)
       │                                            │
       └────────── WebRTC video + audio, direct over LAN ──▶ viewer page (PC browser)
```

- Video (and microphone audio, if enabled) goes directly from the phone to the PC over your local network (WebRTC, peer to peer). No STUN/TURN or other outside server is involved and nothing leaves the network.
- The Node server only serves the two pages and passes the WebRTC offer and answer between them.
- The QR code contains a one-time token that changes on every start.

## Requirements

- **PC:** Node.js 20 or newer, `openssl` on the PATH, a current browser. Developed on Linux.
- **Phone:** a browser that offers screen capture to web pages (`getDisplayMedia`). This was built for and tested with Safari on an iPhone running iOS 27.2.1. Android browsers do not support screen capture at the time of writing; there the page says so and only the camera test works.
- Phone and PC in the same network, without client isolation (guest and many company Wi-Fi networks block device-to-device traffic).

## Usage

```sh
git clone https://github.com/cgadde16/qrcast.git
cd qrcast
npm install
npm start
```

The viewer opens at `http://localhost:8765/`. Then:

1. Scan the QR code with the phone camera and open the link.
2. Accept the certificate warning. In Safari: **Show Details** → **visit this website**.
3. Optionally tick **Include microphone audio**, then tap **Share screen**. Safari asks for the microphone separately.

<p align="center">
  <img src="docs/pairing.png" alt="The pairing page on the PC: a QR code with the line 'Scan to stream your phone'" width="70%">
  &nbsp;
  <img src="docs/phone.png" alt="The page on the phone with a 'Share screen' button" width="21%">
</p>

On the PC you get **Fullscreen**, **Record** (saves a video file through the browser's download) and **Disconnect**. If the phone sends audio, an **Unmute** button appears as well: the stream starts muted because browsers only autoplay silent video. Recordings include the audio either way.

If screen sharing is not available on your phone, **Test with the camera instead** sends the camera picture (with microphone audio if ticked). That tells you whether the connection itself works.

### Why the certificate warning?

Browsers only allow screen capture on HTTPS pages. qrcast therefore creates a self-signed certificate for the PC's LAN address on first start (in `cert/`, recreated when the address changes). The phone does not know this certificate, hence the warning.

## Configuration

Environment variables:

| Variable      | Default            | Meaning                                              |
|---------------|--------------------|------------------------------------------------------|
| `HOST`        | first LAN IPv4     | Address the phone should connect to                  |
| `PHONE_PORT`  | `8443`             | HTTPS port for the phone page (must be reachable from the phone) |
| `VIEWER_PORT` | `8765`             | HTTP port for the viewer page (bound to localhost only) |
| `NO_OPEN`     | unset              | Set to `1` to not open the viewer in the browser     |

If a firewall is running on the PC, `PHONE_PORT` (TCP) and the UDP ports WebRTC picks must be reachable from the phone.

## Security notes

- The phone page and the pairing endpoint are only served with the token from the QR code.
- The viewer page listens on `127.0.0.1` only, so the stream can only be received on the PC itself.
- The private key in `cert/` stays on your machine and is excluded from git.
- This is meant for a network you trust. It is not hardened for use on the open internet.

## Limitations

- Audio means the phone's microphone only. Safari does not let web pages capture the sound apps play, so system audio cannot be streamed.
- One stream at a time. With several viewer tabs open, the most recently opened one gets the stream.
- Apps that protect their content (some streaming and banking apps) show up black.
- Same network only.

## License

[MIT](LICENSE)

The bundled Geist and Geist Mono fonts in `public/fonts/` are licensed under the SIL Open Font License 1.1, see `public/fonts/LICENSE-Geist.txt`. They are served locally so that the pages load nothing from the internet.
