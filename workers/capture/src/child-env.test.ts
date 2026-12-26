import { describe, expect, it } from 'vitest';
import { childEnv } from './child-env.ts';

// What `npm run dev` puts in the worker's environment: the system's keys plus every key of the repo's .env.
const workerEnv = {
  PATH: '/usr/local/bin:/usr/bin',
  HOME: '/home/capture',
  TMPDIR: '/var/tmp/capture',
  LANG: 'en_US.UTF-8',
  LC_ALL: 'C.UTF-8',
  TZ: 'Europe/Brussels',
  FONTCONFIG_PATH: '/etc/fonts',
  XDG_CACHE_HOME: '/tmp/.cache',
  LD_LIBRARY_PATH: '/opt/pwlibs',
  ARTSCII_CAPTURE_TOKEN: 'capture-secret',
  ARTSCII_RUNNER_TOKEN: 'runner-secret',
  ARTSCII_FFMPEG: '/opt/ffmpeg',
  RENDER_URL_KEY: 'render-key',
  HTTPS_PROXY: 'http://proxy.example:3128',
  NODE_OPTIONS: '--require /x.js',
  UNSET: undefined,
};

describe('childEnv', () => {
  it('keeps what Chromium, fontconfig and ffmpeg read, and nothing else', () => {
    expect(childEnv(workerEnv, 'linux')).toEqual({
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/home/capture',
      TMPDIR: '/var/tmp/capture',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C.UTF-8',
      TZ: 'Europe/Brussels',
      FONTCONFIG_PATH: '/etc/fonts',
      XDG_CACHE_HOME: '/tmp/.cache',
      LD_LIBRARY_PATH: '/opt/pwlibs',
    });
  });

  it('never passes the capture token or another secret, on any platform', () => {
    for (const platform of ['linux', 'win32', 'darwin'] as const) {
      const kept = childEnv(workerEnv, platform);
      expect(Object.keys(kept).filter((name) => /ARTSCII|KEY|PROXY|NODE/i.test(name))).toEqual([]);
      expect(Object.values(kept)).not.toContain('capture-secret');
    }
  });

  it('matches Windows names without case, as Windows does', () => {
    const windows = {
      Path: 'C:\\Windows\\system32',
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\capture',
      LOCALAPPDATA: 'C:\\Users\\capture\\AppData\\Local',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      Temp: 'C:\\Users\\capture\\AppData\\Local\\Temp',
      artscii_capture_token: 'capture-secret',
    };
    expect(childEnv(windows, 'win32')).toEqual({
      Path: 'C:\\Windows\\system32',
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\capture',
      LOCALAPPDATA: 'C:\\Users\\capture\\AppData\\Local',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      Temp: 'C:\\Users\\capture\\AppData\\Local\\Temp',
    });
  });
});
