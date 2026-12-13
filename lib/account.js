// Shared account resolution: one account name selects the browser profile.
// - Browser profile: ./auth/<account>/            (camoucat persistent context)
// - Work dir:        ./tmp/<account>/             (all staging/output, gitignored)
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { Camoucat } from "camoucore/camoucat";

const ACCOUNT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export function resolveAccount(rawAccount) {
  if (!rawAccount) {
    throw new Error("Usage: bun main.js <account> <local-file>");
  }
  const account = String(rawAccount).trim();
  if (!ACCOUNT_RE.test(account)) {
    throw new Error(
      `Invalid account "${account}". Use letters, numbers, "-" or "_" only (prevents path traversal).`,
    );
  }
  return {
    account,
    userDataDir: `./auth/${account}`,
    workDir: `./tmp/${account}`,
  };
}

/**
 * Launch the account's Camoucat (Firefox-engine) persistent context.
 * Returns a Playwright BrowserContext; profile persists in userDataDir.
 * `env` replaces (not merges) the browser process environment in
 * camoucore, so callers must spread process.env themselves.
 */
export async function launchProfile(userDataDir, { headless = false, env } = {}) {
  return Camoucat({
    persistent_context: true,
    user_data_dir: userDataDir,
    headless,
    ...(env ? { env } : {}),
  });
}

export function assertBrowserProfile(userDataDir) {
  const account = userDataDir.replace("./auth/", "");
  if (!existsSync(userDataDir)) {
    throw new Error(
      `Browser profile "${userDataDir}" not found. Run: bun login.js ${account}`,
    );
  }
}

export function ensureWorkDir(workDir) {
  mkdirSync(workDir, { recursive: true });
  return workDir;
}

/**
 * Temp-dir policy: create ./tmp/<account>/ if missing,
 * otherwise empty it (remove all entries, keep the dir).
 * Refuses anything outside ./tmp/<account> for safety.
 */
export function ensureCleanWorkDir(workDir) {
  const m = /^.\/tmp\/([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(workDir);
  if (!m) {
    throw new Error(`Refusing to clean unexpected workDir: ${workDir}`);
  }
  if (!existsSync(workDir)) {
    mkdirSync(workDir, { recursive: true });
    return { created: true, cleaned: false };
  }
  for (const entry of readdirSync(workDir)) {
    rmSync(`${workDir}/${entry}`, { recursive: true, force: true });
  }
  return { created: false, cleaned: true };
}

/**
 * Kill lingering Camoucat/Firefox processes holding this account's profile
 * (e.g. left by a crashed run). Matches by exact process name, then
 * filters by profile dir in the command line — never touches other profiles.
 * Returns killed PIDs.
 */
export function killStaleBrowser(userDataDir) {
  const absDir = resolve(userDataDir);
  const killed = [];
  for (const name of ["camoucat-bin", "camoufox-bin", "firefox"]) {
    const list = Bun.spawnSync(["pgrep", "-x", name], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (list.exitCode !== 0) continue;
    for (const pid of list.stdout.toString().split("\n").map((s) => s.trim())) {
      if (!pid || Number.isNaN(Number(pid))) continue;
      const cmd = Bun.spawnSync(["ps", "-o", "args=", "-p", pid], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const args = cmd.exitCode === 0 ? cmd.stdout.toString() : "";
      if (args.includes(userDataDir) || args.includes(absDir)) {
        Bun.spawnSync(["kill", "-TERM", pid], {});
        killed.push(pid);
      }
    }
  }
  return killed;
}
