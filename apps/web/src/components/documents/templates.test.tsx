import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { detail, page, summary } from '@/test/documents';
import { json, problem } from '@/test/fetch-mock';
import { nav, router } from '@/test/render';
import {
  body,
  method,
  mockApi,
  renderApp,
  routes,
  workspace,
  workspaceRoutes,
} from '@/test/workspace';
import type { Role, WorkspaceTemplate } from '@/lib/api/types';
import { DocumentView } from './document-view';
import { DocumentsIndex } from './documents-index';
import { TemplatesPage } from './templates-page';

const DOCS = '/api/v1/workspaces/ws-1/documents';
const TEMPLATES = '/api/v1/workspaces/ws-1/templates';

const BUILT_IN = [
  { key: 'meeting-notes', title: 'Meeting notes', description: 'Agenda, notes and actions.' },
  { key: 'project-brief', title: 'Project brief', description: 'Goals and scope.' },
  { key: 'decision-record', title: 'Decision record', description: 'Context and decision.' },
  { key: 'weekly-plan', title: 'Weekly plan', description: 'Priorities for the week.' },
];

function template(over: Partial<WorkspaceTemplate> & Pick<WorkspaceTemplate, 'id' | 'title'>) {
  return {
    visibility: 'WORKSPACE',
    access: 'MANAGE',
    ownerId: 'user-me',
    updatedAt: '2026-12-10T10:00:00Z',
    version: 1,
    ...over,
  } as WorkspaceTemplate;
}

type Created = {
  id: string;
  parentId?: string;
  templateKey?: string;
  templateId?: string;
  duplicateOf?: string;
};

function setup(role: Role, workspaceTemplates: WorkspaceTemplate[] = []) {
  return mockApi(
    routes(workspaceRoutes(workspace(role)), (url, init) => {
      const m = method({ url: '', init });
      if (url.pathname === TEMPLATES)
        return json(200, { builtIn: BUILT_IN, workspace: workspaceTemplates });
      if (url.pathname === `${DOCS}/recent`) return json(200, { items: [] });
      if (url.pathname === DOCS && m === 'GET') return json(200, page([]));
      if (url.pathname === DOCS && m === 'POST')
        return json(201, detail({ id: 'new-1', title: '' }));
      return undefined;
    }),
  );
}

const created = (calls: ReturnType<typeof setup>) =>
  body(calls.find((c) => c.url.endsWith('/documents') && method(c) === 'POST')!) as Created;

beforeEach(() => {
  nav.routeParams = { slug: 'acme' };
  router.push.mockReset();
});

describe('New page from a template', () => {
  it('lists the built-in and workspace templates and creates from the one chosen', async () => {
    const calls = setup('EDITOR', [
      template({ id: 'tpl-1', title: 'Retro', visibility: 'PRIVATE' }),
    ]);
    renderApp(<DocumentsIndex />, { slug: 'acme' });
    await userEvent.click(await screen.findByRole('button', { name: /From template/ }));
    const dialog = await screen.findByRole('dialog');
    for (const t of [
      'Blank page',
      'Meeting notes',
      'Project brief',
      'Decision record',
      'Weekly plan',
    ])
      expect(
        await within(dialog).findByRole('button', { name: new RegExp(t) }),
      ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: /Retro.*Private template/ }),
    ).toBeInTheDocument();

    await userEvent.click(within(dialog).getByRole('button', { name: /Decision record/ }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/w/acme/d/new-1'));
    const sent = created(calls);
    expect(sent).toMatchObject({ templateKey: 'decision-record' });
    expect(sent.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(sent).not.toHaveProperty('templateId');
    expect(sent).not.toHaveProperty('duplicateOf');
  });

  it('uses a workspace template by id', async () => {
    const calls = setup('EDITOR', [template({ id: 'tpl-1', title: 'Retro' })]);
    renderApp(<DocumentsIndex />, { slug: 'acme' });
    await userEvent.click(await screen.findByRole('button', { name: /From template/ }));
    await userEvent.click(await screen.findByRole('button', { name: /Retro/ }));
    await waitFor(() => expect(router.push).toHaveBeenCalled());
    expect(created(calls)).toMatchObject({ templateId: 'tpl-1' });
  });

  it('is not offered to viewers', async () => {
    setup('VIEWER');
    renderApp(<DocumentsIndex />, { slug: 'acme' });
    expect(await screen.findByRole('link', { name: /Templates/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /From template/ })).not.toBeInTheDocument();
  });
});

describe('Templates page', () => {
  it('shows an empty state and lets editors use a built-in template', async () => {
    const calls = setup('EDITOR');
    renderApp(<TemplatesPage />, { slug: 'acme' });
    expect(await screen.findByText('No workspace templates yet')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Use Weekly plan' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/w/acme/d/new-1'));
    expect(created(calls)).toMatchObject({ templateKey: 'weekly-plan' });
  });

  it('renames and trashes workspace templates you may change', async () => {
    const calls = mockApi(
      routes(workspaceRoutes(workspace('EDITOR')), (url, init) => {
        const m = method({ url: '', init });
        if (url.pathname === TEMPLATES)
          return json(200, {
            builtIn: BUILT_IN,
            workspace: [
              template({ id: 'tpl-1', title: 'Retro' }),
              template({ id: 'tpl-2', title: 'Theirs', access: 'VIEW', ownerId: 'someone' }),
            ],
          });
        if (url.pathname === `${DOCS}/tpl-1` && m === 'PATCH')
          return json(200, detail({ id: 'tpl-1', title: 'Sprint retro', template: true }));
        if (url.pathname === `${DOCS}/tpl-1/trash` && m === 'POST')
          return new Response(null, { status: 204 });
        return undefined;
      }),
    );
    renderApp(<TemplatesPage />, { slug: 'acme' });
    expect(await screen.findByRole('link', { name: 'Retro' })).toHaveAttribute(
      'href',
      '/w/acme/d/tpl-1',
    );
    // Read-only templates (not yours, VIEW) have no actions.
    expect(
      screen.queryByRole('button', { name: 'Actions for template Theirs' }),
    ).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Actions for template Retro' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const rename = await screen.findByRole('dialog');
    const input = within(rename).getByRole('textbox');
    await userEvent.clear(input);
    await userEvent.type(input, 'Sprint retro');
    await userEvent.click(within(rename).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url.endsWith('/documents/tpl-1') && method(c) === 'PATCH')).toBe(
        true,
      ),
    );
    expect(
      body(calls.find((c) => c.url.endsWith('/documents/tpl-1') && method(c) === 'PATCH')!),
    ).toMatchObject({ title: 'Sprint retro', version: 1 });

    await userEvent.click(screen.getByRole('button', { name: 'Actions for template Retro' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move to trash' }));
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Move to trash' }),
    );
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/tpl-1/trash'))).toBe(true));
  });
});

describe('Page menu: duplicate and save as template', () => {
  function pageRoutes(role: Role, over: Partial<Parameters<typeof detail>[0]> = {}) {
    return mockApi(
      routes(workspaceRoutes(workspace(role)), (url, init) => {
        const m = method({ url: '', init });
        if (url.pathname === `${DOCS}/d-1`)
          return json(200, detail({ id: 'd-1', title: 'Plan', access: 'EDIT', ...over }));
        if (url.pathname === `${DOCS}/d-1/visits`) return new Response(null, { status: 204 });
        if (url.pathname === DOCS && m === 'GET')
          return json(200, page([summary({ id: 'k', title: 'K' })]));
        if (url.pathname === DOCS && m === 'POST')
          return json(201, detail({ id: 'copy-1', title: 'Copy of Plan' }));
        if (url.pathname === `${DOCS}/d-1/save-as-template` && m === 'POST')
          return json(201, detail({ id: 'tpl-9', title: 'Plan', template: true }));
        return undefined;
      }),
    );
  }

  it('duplicates the page next to it and opens the copy', async () => {
    const calls = pageRoutes('EDITOR', { parentId: 'p-0' });
    renderApp(<DocumentView documentId="d-1" />, { slug: 'acme' });
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Plan' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/w/acme/d/copy-1'));
    expect(created(calls as never)).toMatchObject({ duplicateOf: 'd-1', parentId: 'p-0' });
  });

  it('saves a copy as a template with the name chosen, retrying with the same id', async () => {
    let attempts = 0;
    const calls = mockApi(
      routes(workspaceRoutes(workspace('EDITOR')), (url, init) => {
        const m = method({ url: '', init });
        if (url.pathname === `${DOCS}/d-1`)
          return json(200, detail({ id: 'd-1', title: 'Plan', access: 'EDIT' }));
        if (url.pathname === `${DOCS}/d-1/visits`) return new Response(null, { status: 204 });
        if (url.pathname === DOCS && m === 'GET') return json(200, page([]));
        if (url.pathname === `${DOCS}/d-1/save-as-template` && m === 'POST')
          return ++attempts === 1
            ? problem(400, 'QUOTA_EXCEEDED')
            : json(201, detail({ id: 'tpl-9', title: 'Plan template', template: true }));
        return undefined;
      }),
    );
    renderApp(<DocumentView documentId="d-1" />, { slug: 'acme' });
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Plan' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /Save as template/ }));
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByRole('textbox', { name: 'Template name' });
    await userEvent.clear(input);
    await userEvent.type(input, 'Plan template');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save template' }));
    expect(
      await within(dialog).findByText(/don't fit in the workspace's storage/),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save template' }));
    expect(await screen.findByText('Saved as a template')).toBeInTheDocument();

    const sent = calls
      .filter((c) => c.url.endsWith('/save-as-template'))
      .map((c) => body(c) as { id: string; title: string });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(sent[1]);
    expect(sent[0]).toMatchObject({ title: 'Plan template' });
    expect(sent[0]!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  });

  it('offers no tree actions on a template, and no save-as-template to viewers', async () => {
    pageRoutes('EDITOR', { template: true, title: 'Plan' });
    const { unmount } = renderApp(<DocumentView documentId="d-1" />, { slug: 'acme' });
    expect(await screen.findByText('Template')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Plan' }));
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeInTheDocument();
    for (const name of ['Duplicate', /Save as template/, 'Add sub-page', 'Move to…'])
      expect(screen.queryByRole('menuitem', { name })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Sub-pages' })).not.toBeInTheDocument();
    unmount();

    pageRoutes('VIEWER', { access: 'VIEW' });
    renderApp(<DocumentView documentId="d-1" />, { slug: 'acme' });
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Plan' }));
    expect(await screen.findByRole('menuitem', { name: 'Share' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Save as template/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Duplicate' })).not.toBeInTheDocument();
  });
});
