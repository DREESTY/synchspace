import { describe, expect, it } from 'vitest';
import { deriveStatus, describeStatus, type StatusInput } from './save-status';

const base: StatusInput = {
  online: true,
  connected: true,
  everConnected: true,
  pending: 0,
  stalled: false,
  closed: undefined,
  signedOut: false,
  tooLarge: false,
};
const status = (o: Partial<StatusInput>) => deriveStatus({ ...base, ...o });

describe('deriveStatus', () => {
  it('is Saved only when connected with nothing waiting for an acknowledgement', () => {
    expect(status({})).toBe('saved');
    expect(status({ pending: 1 })).toBe('saving');
    expect(status({ pending: 1, connected: false })).toBe('reconnecting');
    expect(status({ pending: 0, connected: false })).toBe('reconnecting');
  });

  it('tells a first connection from a reconnection', () => {
    expect(status({ connected: false, everConnected: false })).toBe('connecting');
    expect(status({ connected: false, everConnected: true })).toBe('reconnecting');
  });

  it('reports offline over any connection state', () => {
    expect(status({ online: false })).toBe('offline');
    expect(status({ online: false, pending: 3, connected: false })).toBe('offline');
  });

  it('turns a stalled save or a too-large refusal into an error', () => {
    expect(status({ pending: 2, stalled: true })).toBe('error');
    expect(status({ tooLarge: true })).toBe('error');
    expect(status({ tooLarge: true, online: false })).toBe('error');
  });

  it('puts a closed page and a signed-out session above everything else', () => {
    expect(status({ closed: 'access-revoked', online: false, pending: 4 })).toBe('lost-access');
    expect(status({ signedOut: true, pending: 1 })).toBe('signed-out');
    expect(status({ closed: 'document-deleted', signedOut: true })).toBe('lost-access');
  });
});

describe('describeStatus', () => {
  it('counts the waiting changes and warns about keeping the tab open', () => {
    expect(describeStatus('saving', 1).detail).toContain('1 change ');
    expect(describeStatus('offline', 3).detail).toMatch(/3 changes not saved yet/);
    expect(describeStatus('reconnecting', 2).detail).toMatch(/Keep this tab open/);
    expect(describeStatus('saved', 0).label).toBe('Saved');
  });

  it('explains why a page was closed', () => {
    expect(describeStatus('lost-access', 0, 'access-revoked').label).not.toBe(
      describeStatus('lost-access', 0, 'document-deleted').label,
    );
  });
});
