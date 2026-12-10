import { describe, expect, it } from 'vitest';
import { crumbsFor } from './breadcrumbs';

describe('crumbsFor', () => {
  it('names the workspace and links ancestors', () => {
    expect(crumbsFor('/w/acme/settings/security', 'Acme Design')).toEqual([
      { label: 'Acme Design', href: '/w/acme' },
      { label: 'Settings', href: '/w/acme/settings' },
      { label: 'Security' },
    ]);
    expect(crumbsFor('/w/acme', 'Acme Design')).toEqual([
      { label: 'Acme Design', href: '/w/acme' },
      { label: 'Overview' },
    ]);
  });
  it('falls back to the slug while the name loads', () => {
    expect(crumbsFor('/w/acme/members')[0]).toEqual({ label: 'acme', href: '/w/acme' });
  });
  it('covers app pages', () => {
    expect(crumbsFor('/app/new')).toEqual([
      { label: 'Home', href: '/app' },
      { label: 'New workspace' },
    ]);
    expect(crumbsFor('/app')).toEqual([{ label: 'Home' }]);
  });
});
