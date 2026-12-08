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
