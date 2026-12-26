// The environment the capture worker hands to the programs it starts: Chromium (harness/browser.ts) and ffmpeg
// (encode/ffmpeg.ts). Both run next to untrusted model output, and the worker's own environment holds its capture
// token (ARTSCII_CAPTURE_TOKEN) and, under `npm run dev`, every key of the repo's .env, server secrets included
// (`node --env-file`). A renderer escape, a crash dump or a child process that logs its environment would hand them
// out. So a child gets an allowlist: what Chromium, fontconfig and ffmpeg read on Linux, Windows and macOS,
// and nothing named ARTSCII_*. Playwright adds nothing of its own to Chromium's environment (playwright-core 1.64.0,
// `amendEnvironment` returns it unchanged), so this list is all Chromium sees.

type Env = Record<string, string | undefined>;

/**
 * Exact names a child keeps. Upper case: on Windows names are matched without case, as Windows does (`Path`,
 * `SystemRoot`).
 */
const KEEP = new Set([
  // Every platform: finding programs and libraries, the user's home and temp folders, the locale and the time zone.
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LANGUAGE',
  'TZ',
  // Linux: Playwright's system libraries where they are not installed system-wide (LD_LIBRARY_PATH).
  'LD_LIBRARY_PATH',
  // Windows: Chromium and ffmpeg need the system folders, the user's profile folders and the process basics.
  'SYSTEMROOT',
  'WINDIR',
  'SYSTEMDRIVE',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'USERNAME',
  'USERDOMAIN',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432',
  'ALLUSERSPROFILE',
  'PUBLIC',
  'COMPUTERNAME',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  // macOS: the text encoding CoreFoundation expects.
  '__CF_USER_TEXT_ENCODING',
]);

/**
 * Name prefixes a child keeps: the locale categories (`LC_ALL`, `LC_CTYPE`, ...), fontconfig's settings and the XDG
 * folders, where fontconfig finds fonts and Chromium keeps its caches (the capture image points XDG_CACHE_HOME and
 * XDG_CONFIG_HOME at its tmpfs, ADR 0020).
 */
const KEEP_PREFIXES = ['LC_', 'FONTCONFIG_', 'XDG_'];

/**
 * The allowlisted part of `env`, for a child process of the worker. Never an ARTSCII_* key, whatever the list
 * above says, and nothing else: no proxy settings (Chromium on Linux would follow them), no NODE_* options, no
 * tokens, no keys from .env.
 */
export function childEnv(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const key = platform === 'win32' ? name.toUpperCase() : name;
    if (key.toUpperCase().startsWith('ARTSCII_')) continue;
    if (KEEP.has(key) || KEEP_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      kept[name] = value;
    }
  }
  return kept;
}
