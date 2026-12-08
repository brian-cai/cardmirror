/**
 * Open a received session copy (copy-request.ts) as a new, unsaved
 * document in its own window, the way Recover Previous Version opens a
 * version. No Loro: the copy is an ordinary slice of the whole document.
 *
 * Once open it leaves the inbox: a whole document is big, and main sends
 * the entire inbox to every window on each change. The opened copy is an
 * unsaved document (closing it asks first, and it is journaled), so the
 * user keeps it by saving it.
 */

import { serializeNative } from '../../native/index.js';
import { schema } from '../../schema/index.js';
import { checkedSliceFromJSON } from '../../schema/slice-check.js';
import { getElectronHost } from '../host/index.js';
import { appVersion } from '../install-info.js';
import { showToast } from '../toast.js';
import { inboxStore, type InboxItem } from './inbox-store.js';

export async function openSessionCopy(item: Pick<InboxItem, 'id' | 'label' | 'sliceJson'>): Promise<boolean> {
  const host = getElectronHost();
  if (!host) return false;
  try {
    const slice = checkedSliceFromJSON(item.sliceJson);
    const node = schema.topNodeType.createAndFill(null, slice.content);
    if (!node) throw new Error('not a whole document');
    await host.spawnWindow({
      filename: item.label || 'Session copy',
      bytes: serializeNative(node, { appVersion }),
      handle: null, // a copy: unsaved until the user saves it somewhere
      format: 'cmir',
      uid: null,
      // Unsaved work: closing asks, and it is journaled for recovery.
      markDirty: true,
    });
    await inboxStore.remove(item.id);
    showToast(`Opened \u201c${item.label || 'Session copy'}\u201d. It\u2019s out of your Inbox now: save it to keep it.`);
    return true;
  } catch (err) {
    console.error('[session-copy] could not open the copy:', err);
    showToast('Couldn’t open that copy as a document. You can still insert it from the Inbox.');
    return false;
  }
}
