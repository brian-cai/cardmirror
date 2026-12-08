// @vitest-environment node
/**
 * macOS bundle-swap updater (2026-07-16, Tauri's mechanism ported —
 * see mac-swap-update.ts). The generated helper script IS the
 * safety-critical artifact, so its content is what gets asserted:
 * wait-for-exit, verified extraction, quarantine strip, backup-and-
 * restore-on-failure, relaunch. Plus the self-updatability gate
 * (bundle shape, translocation, writability).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, chmodSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildSwapScript,
  bundlePathFromExe,
  macBundleSelfUpdatable,
  macUpdateBlockReason,
  shouldOfferMoveAtLaunch,
} from '../../apps/desktop/src/mac-swap-update.js';

// The module is darwin-only. POSIX assertions hold on the mac and linux
// CI legs; Windows can't represent them (path.resolve maps /Applications
// to a drive letter, and chmod is a no-op so the writability rejection
// can't be exercised).
const describePosix = describe.skipIf(process.platform === 'win32');

describePosix('bundlePathFromExe', () => {
  it('resolves the .app bundle from the executable path', () => {
    expect(bundlePathFromExe('/Applications/CardMirror.app/Contents/MacOS/cardmirror')).toBe(
      '/Applications/CardMirror.app',
    );
  });

  it('returns null for a non-bundle layout', () => {
    expect(bundlePathFromExe('/usr/local/bin/deep/nested/cardmirror')).toBeNull();
  });
});

describePosix('macBundleSelfUpdatable', () => {
  it('rejects Gatekeeper-translocated copies', () => {
    expect(
      macBundleSelfUpdatable(
        '/private/var/folders/x/AppTranslocation/ABC/d/CardMirror.app/Contents/MacOS/cardmirror',
      ),
    ).toBe(false);
  });

  it('accepts a writable bundle; rejects an unwritable parent', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cm-swap-'));
    try {
      const bundle = path.join(dir, 'CardMirror.app');
      mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
      const exe = path.join(bundle, 'Contents', 'MacOS', 'cardmirror');
      expect(macBundleSelfUpdatable(exe)).toBe(true);
      chmodSync(bundle, 0o555);
      try {
        expect(macBundleSelfUpdatable(exe)).toBe(false);
      } finally {
        chmodSync(bundle, 0o755);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describePosix('buildSwapScript', () => {
  const script = buildSwapScript({
    pid: 4242,
    zipPath: "/tmp/it's a test/CardMirror-1.0-universal-mac.zip",
    appBundlePath: '/Applications/CardMirror.app',
  });

  it('waits for the app to exit before touching anything', () => {
    expect(script).toContain('PID=4242');
    expect(script).toContain('kill -0 "$PID"');
    expect(script).toContain('app never exited');
  });

  it('quotes paths safely (spaces and single quotes)', () => {
    expect(script).toContain(`'/tmp/it'\\''s a test/CardMirror-1.0-universal-mac.zip'`);
    expect(script).toContain(`'/Applications/CardMirror.app'`);
  });

  it('strips quarantine from the extracted bundle before the swap', () => {
    const stripIdx = script.indexOf('xattr -dr com.apple.quarantine');
    const swapIdx = script.indexOf('mv "$APP" "$STAGE/previous.app"');
    expect(stripIdx).toBeGreaterThan(0);
    expect(swapIdx).toBeGreaterThan(stripIdx);
  });

  it('restores the old bundle when the swap fails, and always relaunches', () => {
    expect(script).toContain('fail_restore');
    expect(script).toContain('mv "$STAGE/previous.app" "$APP"');
    expect(script).toContain('open -n "$APP"');
  });

  it('relaunches by default, and never after an install on quit (not even on failure)', () => {
    expect(script).toContain('RELAUNCH=1');
    const onQuit = buildSwapScript({ pid: 1, zipPath: '/tmp/u.zip', appBundlePath: '/Applications/CardMirror.app', relaunch: false });
    expect(onQuit).toContain('RELAUNCH=0');
    // fail_restore's open is behind the check, and so is the one at the end.
    expect(onQuit).toContain('[ "$RELAUNCH" = 1 ] && open "$APP"');
    expect(onQuit.split('\n').filter((l) => /\bopen\b.*"\$APP"/.test(l))).toHaveLength(2);
    expect(onQuit.split('\n').filter((l) => /^\s*open -n "\$APP"/.test(l))).toHaveLength(1);
    expect(onQuit).toMatch(/if \[ "\$RELAUNCH" = 1 \]; then\n\s+echo "== swap done; relaunching"\n\s+open -n "\$APP"/);
  });

  it('verifies the new bundle\'s code signature, and its signer, before the swap', () => {
    const verifyIdx = script.indexOf('codesign --verify --deep --strict "$NEWAPP"');
    const signerIdx = script.indexOf('-R="$REQ" "$NEWAPP"');
    const swapIdx = script.indexOf('mv "$APP" "$STAGE/previous.app"');
    expect(verifyIdx).toBeGreaterThan(0);
    expect(signerIdx).toBeGreaterThan(verifyIdx);
    expect(swapIdx).toBeGreaterThan(signerIdx);
    expect(script).toContain('Signature=adhoc');
  });

  it('extraction failure aborts before the old bundle is touched', () => {
    const extractIdx = script.indexOf('ditto -x -k');
    const backupIdx = script.indexOf('mv "$APP" "$STAGE/previous.app"');
    expect(extractIdx).toBeGreaterThan(0);
    expect(backupIdx).toBeGreaterThan(extractIdx);
  });
});

describePosix('macUpdateBlockReason', () => {
  it('says move outside Applications and admin inside it', () => {
    const exe = '/private/var/folders/x/AppTranslocation/ABC/d/CardMirror.app/Contents/MacOS/cardmirror';
    expect(macUpdateBlockReason(exe, false)).toBe('move');
    expect(macUpdateBlockReason(exe, true)).toBe('admin');
  });
});

describe('shouldOfferMoveAtLaunch', () => {
  const base = {
    platform: 'darwin',
    packaged: true,
    lite: false,
    inApplicationsFolder: false,
    lastAskedDay: null as string | null,
    today: '2026-11-05',
  };
  it('asks a packaged Mac copy outside Applications, once a day', () => {
    expect(shouldOfferMoveAtLaunch(base)).toBe(true);
    expect(shouldOfferMoveAtLaunch({ ...base, lastAskedDay: '2026-11-04' })).toBe(true);
    expect(shouldOfferMoveAtLaunch({ ...base, lastAskedDay: '2026-11-05' })).toBe(false);
  });
  it('never asks in Applications, in Lite, unpackaged, or off the Mac', () => {
    expect(shouldOfferMoveAtLaunch({ ...base, inApplicationsFolder: true })).toBe(false);
    expect(shouldOfferMoveAtLaunch({ ...base, lite: true })).toBe(false);
    expect(shouldOfferMoveAtLaunch({ ...base, packaged: false })).toBe(false);
    expect(shouldOfferMoveAtLaunch({ ...base, platform: 'win32' })).toBe(false);
  });
});

// The install-on-quit script, run for real on an ad-hoc-signed stand-in
// bundle (macOS only: ditto, codesign). Never opens anything: relaunch is
// off, and the stand-in has no Info.plist for `open` to launch anyway.
describe.skipIf(process.platform !== 'darwin')('install on quit (script run for real)', () => {
  const { execFileSync, spawn, spawnSync } = require('node:child_process') as typeof import('node:child_process');
  const { writeFileSync, readFileSync, existsSync } = require('node:fs') as typeof import('node:fs');

  function makeApp(dir: string, marker: string): string {
    const app = path.join(dir, 'CardMirror.app');
    mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(path.join(app, 'Contents', 'Resources'), { recursive: true });
    // A real Mach-O executable (sleep) so the bundle can be signed and run.
    execFileSync('cp', ['/bin/sleep', path.join(app, 'Contents', 'MacOS', 'cardmirror')]);
    writeFileSync(path.join(app, 'Contents', 'Resources', 'marker.txt'), marker);
    writeFileSync(
      path.join(app, 'Contents', 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
        '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>cardmirror</string>' +
        '<key>CFBundleIdentifier</key><string>test.cardmirror.swap</string></dict></plist>\n',
    );
    execFileSync('codesign', ['-s', '-', '--force', '--deep', app], { stdio: 'ignore' });
    return app;
  }
  const deadPid = (): number => {
    const r = spawnSync('/usr/bin/true');
    return r.pid!;
  };
  const run = (dir: string, zipPath: string, app: string): void => {
    const script = path.join(dir, 'swap.sh');
    writeFileSync(script, buildSwapScript({ pid: deadPid(), zipPath, appBundlePath: app, relaunch: false }));
    execFileSync('/bin/bash', [script], { env: { ...process.env, TMPDIR: dir } });
  };
  const marker = (app: string): string => readFileSync(path.join(app, 'Contents', 'Resources', 'marker.txt'), 'utf8');

  function setup(): { dir: string; app: string; zip: string } {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cm-swap-run-'));
    const installed = path.join(dir, 'installed');
    const next = path.join(dir, 'next');
    mkdirSync(installed);
    mkdirSync(next);
    const app = makeApp(installed, 'OLD');
    const zip = path.join(dir, 'update.zip');
    execFileSync('ditto', ['-c', '-k', '--keepParent', makeApp(next, 'NEW'), zip]);
    return { dir, app, zip };
  }

  it('swaps in the new bundle', () => {
    const { dir, app, zip } = setup();
    try {
      run(dir, zip, app);
      expect(marker(app)).toContain('NEW');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a corrupt zip leaves the old bundle in place', () => {
    const { dir, app } = setup();
    try {
      const bad = path.join(dir, 'bad.zip');
      writeFileSync(bad, 'not a zip');
      try {
        run(dir, bad, app);
      } catch {
        /* exit 1 is the failure path */
      }
      expect(marker(app)).toContain('OLD');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves the bundle alone when the app was opened again', () => {
    const { dir, app, zip } = setup();
    const running = spawn(path.join(app, 'Contents', 'MacOS', 'cardmirror'), ['30'], { stdio: 'ignore' });
    try {
      run(dir, zip, app);
      expect(marker(app)).toContain('OLD');
      expect(existsSync(zip)).toBe(true);
    } finally {
      running.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
