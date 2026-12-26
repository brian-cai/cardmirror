// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomsError } from '../../src/editor/collab/room-client.js';
import type { TeamContext } from '../../src/editor/collab/team-sessions.js';
import {
  DENIED_GRACE_MS,
  SENT_REQUEST_TTL_MS,
  __resetSentJoinRequestsForTests,
  cancelSentRequest,
  checkSentRequests,
  rememberSentRequest,
  sentRequestState,
} from '../../src/editor/collab/sent-join-requests.js';

/** A relay holding these request ids for every room. */
function relay(ids: string[]) {
  const client = {
    listJoinRequests: vi.fn(async (_room: string) => ids.map((requestId) => ({ requestId, blob: '', createdAt: 0 }))),
    deleteJoinRequest: vi.fn(async (_room: string, id: string) => void ids.splice(ids.indexOf(id), 1)),
  };
  return { ids, client, ctx: { client, baseUrl: '', teamKey: '' } as unknown as TeamContext };
}
const never = (): boolean => false;

beforeEach(() => __resetSentJoinRequestsForTests());

describe('what became of a join request we sent', () => {
  const T = Date.now();

  it('waiting, then gone with no invite: denied after the grace, reported once', async () => {
    const r = relay(['a']);
    rememberSentRequest('room', 'a', 'Aff K', T);
    expect(await checkSentRequests(r.ctx, never, () => T)).toEqual([]);
    expect(sentRequestState('room')).toBe('sent');
    r.ids.length = 0;
    expect(await checkSentRequests(r.ctx, never, () => T + 1000)).toEqual([]);
    expect(sentRequestState('room')).toBe('sent'); // the invite may still be on its way
    const later = T + 1000 + DENIED_GRACE_MS;
    expect(await checkSentRequests(r.ctx, never, () => later)).toEqual([{ roomId: 'room', name: 'Aff K' }]);
    expect(sentRequestState('room')).toBe('denied');
    expect(await checkSentRequests(r.ctx, never, () => later + 1)).toEqual([]);
  });

  it('gone with an invite is an approval, even one that arrives late', async () => {
    const r = relay([]);
    rememberSentRequest('room', 'a', 'Aff K', T);
    await checkSentRequests(r.ctx, never, () => T);
    await checkSentRequests(r.ctx, never, () => T + DENIED_GRACE_MS);
    expect(sentRequestState('room')).toBe('denied');
    expect(await checkSentRequests(r.ctx, (room, at) => room === 'room' && at === T, () => T + DENIED_GRACE_MS + 1)).toEqual([]);
    expect(sentRequestState('room')).toBe('none');
  });

  it('an ended session is forgotten; being offline changes nothing', async () => {
    const r = relay(['a']);
    rememberSentRequest('room', 'a', 'Aff K', T);
    r.client.listJoinRequests.mockRejectedValueOnce(new RoomsError(0, 'offline'));
    await checkSentRequests(r.ctx, never, () => T);
    expect(sentRequestState('room')).toBe('sent');
    r.client.listJoinRequests.mockRejectedValueOnce(new RoomsError(410, 'ended'));
    expect(await checkSentRequests(r.ctx, never, () => T)).toEqual([]);
    expect(sentRequestState('room')).toBe('none');
  });

  it('expires with the relay\u2019s copy', async () => {
    rememberSentRequest('room', 'a', 'Aff K', Date.now() - SENT_REQUEST_TTL_MS - 1);
    expect(sentRequestState('room')).toBe('none');
  });

  it('cancel deletes it on the relay; offline, the request stands', async () => {
    const r = relay(['a']);
    rememberSentRequest('room', 'a', 'Aff K', T);
    r.client.deleteJoinRequest.mockRejectedValueOnce(new RoomsError(0, 'offline'));
    expect(await cancelSentRequest(r.ctx, 'room')).toBe(false);
    expect(sentRequestState('room')).toBe('sent');
    expect(await cancelSentRequest(r.ctx, 'room')).toBe(true);
    expect(r.client.deleteJoinRequest).toHaveBeenLastCalledWith('room', 'a');
    expect(r.ids).toEqual([]);
    expect(sentRequestState('room')).toBe('none');
  });

  it('cancelled while a check was running stays cancelled', async () => {
    const r = relay([]);
    rememberSentRequest('room', 'a', 'Aff K', T);
    const check = checkSentRequests(r.ctx, never, () => T);
    await cancelSentRequest(r.ctx, 'room');
    await check;
    expect(sentRequestState('room')).toBe('none');
  });
});
