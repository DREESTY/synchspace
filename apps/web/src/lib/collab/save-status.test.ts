import { describe, expect, it } from 'vitest';
import {
  canStillSave,
  deriveLocal,
  deriveStatus,
  describeStatus,
  type StatusInput,
} from './save-status';

const base: StatusInput = {
  online: true,
  connected: true,
  everConnected: true,
  pending: 0,
  stalled: false,
  closed: undefined,
  signedOut: false,
  tooLarge: false,
  readOnly: false,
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

  it('calls a stalled save an error (still retrying)', () => {
    expect(status({ pending: 2, stalled: true })).toBe('error');
    expect(canStillSave('error')).toBe(true);
  });

  it("says changes can't be saved when they never will be: too large, or view only now", () => {
    expect(status({ tooLarge: true })).toBe('cannot-save');
    expect(status({ tooLarge: true, online: false })).toBe('cannot-save');
    expect(status({ invalidContent: true, pending: 1 })).toBe('cannot-save');
    expect(status({ invalidContent: true, online: false })).toBe('cannot-save');
    expect(status({ readOnly: true, pending: 2 })).toBe('cannot-save');
    expect(status({ readOnly: true, pending: 2, online: false })).toBe('cannot-save');
    expect(status({ readOnly: true, pending: 0 })).toBe('saved'); // a reader with nothing pending
    for (const s of ['cannot-save', 'lost-access', 'signed-out', 'saved'] as const) {
      expect(canStillSave(s)).toBe(false);
    }
    for (const s of ['connecting', 'saving', 'offline', 'reconnecting'] as const) {
      expect(canStillSave(s)).toBe(true);
    }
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

  it('never suggests that changes which cannot be saved will be', () => {
    for (const why of ['too-large', 'invalid-content', 'read-only'] as const) {
      const { label, detail } = describeStatus('cannot-save', 3, undefined, why);
      expect(label).toBe('Not saved');
      expect(detail).toMatch(/3 changes couldn't be saved and won't be/);
      expect(detail).not.toMatch(/retrying|keep this tab open|once reconnected|back online/i);
    }
    expect(describeStatus('cannot-save', 1, undefined, 'read-only').detail).toMatch(/view only/);
    expect(describeStatus('cannot-save', 1, undefined, 'too-large').detail).toMatch(/size limit/);
    expect(describeStatus('cannot-save', 1, undefined, 'invalid-content').detail).toMatch(
      /refused a change.*Reload the page/,
    );
  });

  it('explains why a page was closed', () => {
    expect(describeStatus('lost-access', 0, 'access-revoked').label).not.toBe(
      describeStatus('lost-access', 0, 'document-deleted').label,
    );
  });
});

describe('deriveLocal (Phase 6 M2)', () => {
  it('off without a store; nothing to say without pending changes', () => {
    expect(deriveLocal({ mode: 'off', unstored: 3 }, 3)).toBe('off');
    expect(deriveLocal({ mode: 'active', unstored: 0 }, 0)).toBe('none');
    expect(deriveLocal({ mode: 'failed', unstored: 2 }, 0)).toBe('none');
  });

  it('stored only when every change made here is confirmed written', () => {
    expect(deriveLocal({ mode: 'active', unstored: 0 }, 2)).toBe('stored');
    expect(deriveLocal({ mode: 'active', unstored: 1 }, 2)).toBe('saving');
    expect(deriveLocal({ mode: 'opening', unstored: 0 }, 1)).toBe('saving');
  });

  it('failed while some waiting change is not stored', () => {
    expect(deriveLocal({ mode: 'failed', unstored: 1 }, 1)).toBe('failed');
    // A failed write of the server's updates only: every change made here is stored.
    expect(deriveLocal({ mode: 'failed', unstored: 0 }, 1)).toBe('stored');
  });

  it('never turns "Saved" into anything else, nor anything into "Saved"', () => {
    for (const local of ['off', 'none', 'saving', 'stored', 'failed'] as const) {
      expect(describeStatus('saved', 0, undefined, undefined, local).label).toBe('Saved');
      for (const status of ['offline', 'reconnecting', 'connecting', 'saving', 'error'] as const) {
        expect(describeStatus(status, 1, undefined, undefined, local).label).not.toMatch(/Saved/);
      }
    }
  });
});
