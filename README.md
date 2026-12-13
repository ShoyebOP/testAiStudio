# AI Studio Study Notes

Turn local files into study-ready notes with Google AI Studio — one command per
file, isolated per Google account.

For each run the script attaches your file directly to a fresh AI Studio chat
(model from `./config.json`, default `gemini-3.8-flash`, via URL parameter —
no settings cards to click),
applies your global system instructions, waits for the response, copies it as
Markdown, and saves it to `./notes/<input-name>.md`. Input files are cleaned
up afterwards.

## How it works

One account name selects the browser profile:

| Concern          | Location                        |
| ---------------- | ------------------------------- |
| Browser profile  | `./auth/<account>/`             |
| Staging / temp   | `./tmp/<account>/` (cleaned every run) |
| Study notes      | `./notes/<input-name>.md` (global, kept) |
| System instructions | `./system_instructions.md` (global file) |

Pipeline per run (`bun main.js <account> <local-file>`):

1. **Stage** — `./tmp/<account>/` created or emptied, file copied in.
2. **AI Studio chat** — Camoucat (Firefox engine) browser with the account's
   profile: new chat (model from URL) → set system instructions (autosaves to
   localStorage; polled, no fixed sleep) → attach the staged file directly
   via the hidden `input[type=file]` (`setInputFiles`, no native picker) →
   wait until the chip shows a token count → Run. Verified with 38 MB and
   57 MB audio files — no Drive/rclone routing needed.
3. **Wait + copy** — done = Stop button gone + Run back + last-turn text
   stable (cheap poll, no whole-page reflow); then *Open options → Copy as
   markdown*. The clipboard write is captured by hooking the site's own
   `writeText`/`execCommand('copy')`, avoiding Firefox's missing
   clipboard-read permission.
4. **Save + clean** — note written, read back, and only if non-empty the
   staged copy and the **original input file** are deleted.

Transient Google-side flakes (e.g. the red *"failed to load file"* popup) are
retried automatically: the browser is closed and the flow restarts from a
fresh chat, up to 3 attempts.

> ⚠️ **Destructive by design:** on success the original input file is deleted
> from disk. Keep backups of anything irreplaceable.

## Prerequisites

- [Bun](https://bun.sh) (tested on 1.4.x)
- A Google account per profile you want to use
- Linux x86_64 or arm64 (Camoucat ships `lin.x86_64` and `lin.arm64` builds)
- Linux with a display for headed runs (or `--headless`)

### System libraries

Camoufox is a Firefox build and needs the GTK stack. Short seed commands
(pacman/apt resolve the rest; `libglvnd` first keeps Mesa/LLVM out):

**Arch / Arch ARM:**
```bash
sudo pacman -S --needed libglvnd bun gtk3 nss icu glycin alsa-lib libseccomp xorg-server-xvfb x11vnc
```

**Debian / Ubuntu:**
```bash
sudo apt-get update && sudo apt-get install -y --no-install-recommends \
  libglvnd0 libgtk-3-0 libnss3 libnspr4 libasound2 libdbus-glib-1-2 \
  libxt6 libx11-xcb1 libgbm1 libdrm2 libxss1 xvfb x11vnc
curl -fsSL https://bun.sh/install | bash   # Bun (no apt package)
```

Drop `xvfb`/`x11vnc` (Arch: `xorg-server-xvfb`) for headless-only installs.
Verify completeness with
`ldd ~/.cache/camoucat/browsers/official/*/libxul.so | grep "not found"`
(empty output = complete).

## Install

```bash
bun install
```

`camoucore` (`^0.8.2` in `package.json`) downloads its Camoucat Firefox binary
on first launch (~1.22 GiB, cached at `~/.cache/camoucat/`). Do **not**
`playwright install chromium`. `playwright-core` is ranged `^1.62.0` —
camoucore caps `<1.63` because Playwright minors change the Firefox
(Juggler) protocol, so stay within that range even though newer
Playwright releases exist.

If a Camoucat browser build is already installed on the machine, copy/seed it
into `~/.cache/camoucat/` (including the `.0.5_FLAG` file — without it
camoucore wipes the cache dir as "incompatible") instead of downloading.

## Add an account

Repeat once per Google account. Example account name: `ridoy`.

**Browser login** (headed — sign in manually):

```bash
bun login.js ridoy
```

A browser opens on Google's sign-in page. Sign in, then press Enter in the
terminal. Cookies persist in `./auth/ridoy/` (a Firefox profile).

**Headless device (no display)?** Use a virtual display exposed over VNC:

```bash
bun login.js ridoy --virtual            # auto port from 5900
bun login.js ridoy --virtual --port 5901
```

This spawns its own `Xvfb` + `x11vnc` (install per *System libraries*
above), prints the address and a one-time password **before** the browser
opens, e.g. `VNC ready: 192.168.1.20:5901   password: ab12cd34`. Connect any
VNC client (or `ssh -L 5901:<lan-ip>:5901 host` + local client), sign in,
then press Enter in the terminal — browser, VNC, and Xvfb all shut down.
Login window only: never forward this port to the internet. Google blocks
sign-in from automation-driven browsers by design, which is why a real
(here: virtual) headed window with a human at the keys is required.

**System instructions** (one global file for all accounts):

```bash
cat ./system_instructions.md   # created with a default on first run
```

Edit it — it is pasted into every chat's *System instructions* card.

### Sharing a logged-in profile with another device

Log in on the headed machine, close the browser, then copy `./auth/<account>/`
to the headless device, excluding caches/locks (`cache2`, `startupCache`,
shader caches, `.parentlock`, `lock`). Use the **same** `camoucore` version
on both machines (profile version lock). One device at a time — simultaneous
use or a sudden IP change can trigger Google re-authentication.

## Usage

```bash
# Headed (default, recommended for login-bound flows)
bun main.js ridoy /path/to/lecture.pdf

# Headless + longer generation timeout
bun main.js ridoy /path/to/lecture.pdf --headless --gen-timeout 45
```

| Arg / flag | Meaning |
| ---------- | ------- |
| `<account>` | Browser profile `./auth/<account>/` |
| `<local-file>` | File to attach directly. **Deleted after a confirmed note.** |
| `--headless` | Hide the browser (default is headed) |
| `--gen-timeout <minutes>` | Max generation wait (default 30; long audio notes need 5–10+) |

Output: `./notes/<input-name-without-ext>.md` — the study note.

**Model:** edit `./config.json` (gitignored, read every run):

```json
{ "model": "gemini-3.8-flash" }
```

Any AI Studio model slug works (it goes in the `new_chat?model=` URL; the
site rewrites/aliases slugs it no longer serves). Missing file/field →
default `gemini-3.8-flash`.

## Project layout

```text
login.js               manual Google sign-in per account (./auth/<name>/)
main.js                full pipeline: stage → chat → attach → notes → cleanup
lib/account.js         account resolution, Camoucat launch, stale-browser kill
lib/aistudio.js        AI Studio selectors/flow (attach, load gate, wait, copy)
system_instructions.md global system instructions (tracked; edit freely)
auth/                  gitignored Firefox profiles per account
tmp/                   gitignored per-account staging (cleaned every run)
notes/                 gitignored generated study notes
```

Key selectors (verified against the live site in Camoucat/Firefox):

- Prompt box `textarea[aria-label="Enter a prompt"]`, Run/Stop buttons by label
- Model via URL: `new_chat?model=<slug>` (no model-card clicks)
- System instructions card `button[data-test-system-instructions-card]` →
  `textarea[aria-label="System instructions"]`; autosave confirmed by polling
  localStorage key `aistudio_all_system_instructions`
- File attach: hidden `input[type="file"]` via `setInputFiles`;
  loaded = `ms-prompt-media` chip shows `\d+ tokens`, loading = `Loading...`
- Latest response: last `ms-chat-turn` → *Open options* →
  *Copy as markdown* → captured clipboard write

## Troubleshooting

| Symptom | Cause / fix |
| ------- | ----------- |
| `profile is already in use` | Another Camoufox/Firefox holds `./auth/<name>/`. Close it; the script auto-kills its own stale PIDs on retry. Never open two runs on the same account. |
| `403 Client Error: rate limit exceeded` (first launch) | GitHub API rate limit while resolving the browser download. Wait and re-run, or seed `~/.cache/camoucat/` from an existing install (see Install). |
| `Missing Xvfb, x11vnc for --virtual login` | Install the login-only packages from *System libraries*, then re-run. |
| VNC client cannot connect | Check the printed LAN IP/port, the one-time password, and host firewall; the VNC server only lives while `login.js` runs. |
| `libgtk-3.so.0: cannot open shared object file` | System libraries missing — install the seed command for your distro (see *System libraries*). |
| Cache dir wiped on launch | `.0.5_FLAG` missing in `~/.cache/camoucat/` — camoucore treats it as incompatible old data. Restore the flag (or the whole seeded dir). |
| Red *failed to load file* popup | Google-side attach flake — retried automatically (fresh browser, up to 3 attempts). |
| `Run button stayed disabled` | File still uploading/processing (large files take minutes on your uplink) — the script waits for the token-count chip first. |
| `Timed out waiting for generation` | Raised default is 30 min; pass `--gen-timeout <minutes>` for longer. |
| Empty-note error | Nothing deleted; fix (`system_instructions.md` empty? generation failed?) and re-run. |
| Upload stuck at large size | Direct attach is `setInputFiles` on `input[type=file]` (verified 57 MB). If a future site change breaks it, the chip never reaches a token count and the retry loop restarts the flow. |

## Privacy

`auth/` (Firefox profiles/cookies), `tmp/`, `notes/`, and `stage/` are
gitignored. Profiles are full Google session state — copy them only over
encrypted channels, never commit them.
