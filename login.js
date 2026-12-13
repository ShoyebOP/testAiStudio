// Manual Google sign-in per account into ./auth/<account>/.
// Default: headed window on this machine's display.
// --virtual: headed window on our own Xvfb display, exposed over VNC so a
// headless device can be logged into from anywhere. Prints the VNC
// address + one-time password before the browser opens.
// Usage: bun login.js <account-name> [--virtual] [--port <5900-65535>]
import { createInterface } from "node:readline";
import { existsSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { launchProfile } from "./lib/account.js";

const args = process.argv.slice(2);
const account = args.find((a) => !a.startsWith("--"));
const virtual = args.includes("--virtual");
let requestedPort = null;
const portIdx = args.indexOf("--port");
if (portIdx !== -1) {
  requestedPort = Number(args[portIdx + 1]);
  if (!Number.isInteger(requestedPort) || requestedPort < 1024 || requestedPort > 65535) {
    throw new Error("Usage: --port must be an integer in 1024..65535");
  }
}
if (!account) {
  throw new Error("Usage: bun login.js <account-name> [--virtual] [--port <port>]");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
let context = null;
let authFile = null;
let closing = false;

function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  (async () => {
    try {
      await context?.close();
    } catch {
      // Already closed, for example if you shut the browser window yourself.
    }
    for (const child of children.reverse()) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
    if (authFile) rmSync(authFile, { force: true });
    process.exit(code);
  })();
}
process.on("SIGINT", () => shutdown(0));

function lanIp() {
  for (const ifaces of Object.values(networkInterfaces())) {
    for (const i of ifaces ?? []) {
      if (i.family === "IPv4" && !i.internal) return i.address;
    }
  }
  return "127.0.0.1";
}

async function freePort(start) {
  for (let port = start; port < start + 50; port++) {
    try {
      const srv = Bun.listen({
        hostname: "127.0.0.1",
        port,
        socket: { data() {} },
      });
      srv.stop(true);
      return port;
    } catch {}
  }
  throw new Error(`No free TCP port in ${start}..${start + 49}`);
}

function freeDisplay(start = 99) {
  for (let n = start; n < start + 50; n++) {
    if (!existsSync(`/tmp/.X11-unix/X${n}`) && !existsSync(`/tmp/.X${n}-lock`)) return n;
  }
  throw new Error(`No free X display number in ${start}..${start + 49}`);
}

function probeRfb(host, port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port, timeout: 400 });
    sock.once("data", (d) => {
      sock.destroy();
      resolve(d.toString().startsWith("RFB "));
    });
    sock.once("error", () => resolve(false));
    sock.once("timeout", () => {
      sock.destroy();
      resolve(false);
    });
  });
}

async function startVirtualDisplay() {
  const missing = ["Xvfb", "x11vnc"].filter((b) => !Bun.which(b));
  if (missing.length) {
    throw new Error(
      `Missing ${missing.join(", ")} for --virtual login. Install:\n` +
        `  Arch:   pacman -S xorg-server-xvfb x11vnc\n` +
        `  Debian: sudo apt-get install -y --no-install-recommends xvfb x11vnc`,
    );
  }
  const displayNum = freeDisplay();
  const display = `:${displayNum}`;
  const ip = lanIp();
  const port = await freePort(requestedPort ?? 5900);
  const password = randomBytes(4).toString("hex");

  const xvfb = Bun.spawn(
    ["Xvfb", display, "-screen", "0", "1280x720x24", "-ac", "-nolisten", "tcp"],
    { stdout: "ignore", stderr: "ignore" },
  );
  children.push(xvfb);
  const socketPath = `/tmp/.X11-unix/X${displayNum}`;
  for (let i = 0; i < 50 && !existsSync(socketPath); i++) {
    if (xvfb.exitCode !== null) throw new Error(`Xvfb exited early (code ${xvfb.exitCode})`);
    await sleep(100);
  }
  if (!existsSync(socketPath)) throw new Error("Timed out waiting for Xvfb socket");

  authFile = join(tmpdir(), `aistudio-vnc-auth-${process.pid}`);
  const stored = Bun.spawnSync(["x11vnc", "-storepasswd", password, authFile], {
    stdout: "ignore",
    stderr: "ignore",
  });
  if (stored.exitCode !== 0) throw new Error("x11vnc -storepasswd failed");

  const vnc = Bun.spawn(
    [
      "x11vnc", "-display", display, "-forever", "-shared",
      "-listen", ip, "-rfbport", String(port), "-rfbauth", authFile, "-quiet",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  children.push(vnc);
  vnc.exited.then((code) => {
    if (!closing) console.log(`WARNING: VNC server exited (code ${code}); remote sign-in unavailable.`);
  });
  let up = false;
  for (let i = 0; i < 30 && !up; i++) {
    up = await probeRfb(ip, port);
    if (!up) await sleep(200);
  }
  if (!up) throw new Error(`VNC server did not start listening on ${ip}:${port}`);

  console.log(`VNC ready: ${ip}:${port}   password: ${password}`);
  console.log(`Connect a VNC client there, sign in, then press Enter here to save and close.`);
  console.log(`(Login window only — never forward this port to the internet.)`);
  return { DISPLAY: display, GDK_BACKEND: "x11", MOZ_ENABLE_WAYLAND: "0" };
}

try {
  const displayEnv = virtual ? await startVirtualDisplay() : null;
  context = await launchProfile(`./auth/${account}`, {
    headless: false,
    // camoucore replaces the whole environment when env is given.
    ...(displayEnv ? { env: { ...process.env, ...displayEnv } } : {}),
  });
} catch (e) {
  console.error(e.message || e);
  shutdown(1);
}

const page = context.pages()[0] ?? (await context.newPage());
await page.goto(
  "https://accounts.google.com/signin/v2/identifier?continue=https%3A%2F%2Fmyaccount.google.com%2F",
);

const rl = createInterface({ input: process.stdin, output: process.stdout });
console.log(
  `Sign in to "${account}", then press Enter here (or Ctrl+C) to save and close.`,
);

rl.once("line", () => {
  rl.close();
  shutdown(0);
});
