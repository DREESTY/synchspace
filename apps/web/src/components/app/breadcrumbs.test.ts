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

  it('shows a page under Pages with the ancestors the API returned', () => {
    expect(
      crumbsFor('/w/acme/d/p3', 'Acme', {
        path: [
          { id: 'p1', title: 'Handbook' },
          { id: 'p2', title: '' },
          { id: 'p3', title: 'Leave policy' },
        ],
        title: 'Leave policy',
      }),
    ).toEqual([
      { label: 'Acme', href: '/w/acme' },
      { label: 'Pages', href: '/w/acme/documents' },
      { label: 'Handbook', href: '/w/acme/d/p1' },
      { label: 'Untitled', href: '/w/acme/d/p2' },
      { label: 'Leave policy' },
    ]);
    // Before it loads: a neutral label, never the id.
    expect(crumbsFor('/w/acme/d/p3', 'Acme').at(-1)).toEqual({ label: 'Page' });
    expect(crumbsFor('/w/acme/documents/trash', 'Acme').slice(1)).toEqual([
      { label: 'Pages', href: '/w/acme/documents' },
      { label: 'Trash' },
    ]);
  });
});
