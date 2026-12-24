import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+([+-][A-Za-z0-9.-]+)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const DEFAULT_RELEASE_BASE = 'https://github.com/rfcclub/orca/releases/download';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function parseSidecarDigest(text, expectedFilename) {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(trimmed);
    if (!m) continue;
    const file = m[2].trim();
    if (file === expectedFilename || file.endsWith(`/${expectedFilename}`)) {
      return m[1].toLowerCase();
    }
  }
  const bare = /^([a-fA-F0-9]{64})$/.exec(text.trim());
  if (bare) return bare[1].toLowerCase();
  throw new Error(`Could not parse SHA-256 checksum for ${expectedFilename} from sidecar`);
}

async function fetchBuffer(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Download failed (${res.status} ${res.statusText}): ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Downloads gotako-orca-<version>.tgz and its .sha256 sidecar from GitHub Releases,
 * verifies checksum integrity (against both the sidecar and optional pinned SHA-256),
 * and installs it into a temporary prefix outside the consuming repository.
 */
export async function installOrcaFromRelease(env = process.env) {
  const version = (env.ORCA_VERSION || '').trim();
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid ORCA_VERSION: expected pinned semver (got "${version}")`);
  }
  const pinnedSha = (env.ORCA_SHA256 || '').trim().toLowerCase();
  if (pinnedSha && !SHA256_RE.test(pinnedSha)) {
    throw new Error(`Invalid ORCA_SHA256: expected 64 hex characters`);
  }
  const baseUrl = (env.ORCA_RELEASE_BASE_URL || DEFAULT_RELEASE_BASE).replace(/\/+$/, '');
  if (!baseUrl.startsWith('https://') && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(baseUrl)) {
    throw new Error(`ORCA_RELEASE_BASE_URL must use https:// (got "${baseUrl}")`);
  }

  const filename = `gotako-orca-${version}.tgz`;
  const tag = `v${version}`;
  const tgzUrl = `${baseUrl}/${tag}/${filename}`;
  const sidecarUrl = `${tgzUrl}.sha256`;

  const [tgzBytes, sidecarBytes] = await Promise.all([
    fetchBuffer(tgzUrl),
    fetchBuffer(sidecarUrl),
  ]);

  const actualSha = sha256(tgzBytes);
  const sidecarSha = parseSidecarDigest(sidecarBytes.toString('utf8'), filename);
  if (actualSha !== sidecarSha) {
    throw new Error(`Checksum mismatch against .sha256 sidecar for ${filename}: expected ${sidecarSha}, got ${actualSha}`);
  }
  if (pinnedSha && actualSha !== pinnedSha) {
    throw new Error(`Checksum mismatch against pinned orca-sha256 for ${filename}: expected ${pinnedSha}, got ${actualSha}`);
  }

  const tempRoot = env.RUNNER_TEMP || tmpdir();
  const prefix = env.ORCA_INSTALL_PREFIX ? resolve(env.ORCA_INSTALL_PREFIX) : join(tempRoot, 'orca-cli-prefix');
  mkdirSync(prefix, { recursive: true });
  const tgzPath = join(prefix, filename);
  writeFileSync(tgzPath, tgzBytes, { mode: 0o600 });

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const install = spawnSync(
    npmCmd,
    ['install', '--no-audit', '--no-fund', '--prefix', prefix, tgzPath],
    { encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (install.error || install.status !== 0) {
    const detail = install.error ? install.error.message : (install.stderr || install.stdout || `exit ${install.status}`).trim();
    throw new Error(`Failed to install ${filename}: ${detail}`);
  }

  const cmd = join(prefix, 'node_modules', '.bin', process.platform === 'win32' ? 'orca.cmd' : 'orca');
  // Verify the installed binary path exists before returning.
  readFileSync(cmd);

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `cmd=${cmd}\nsha256=${actualSha}\n`, 'utf8');
  }
  return { cmd, sha256: actualSha, tgzPath, prefix };
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  installOrcaFromRelease(process.env).catch((err) => {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
