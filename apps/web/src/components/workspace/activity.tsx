'use client';

import { ChevronDown, ChevronRight, Copy, History, RotateCcw, ShieldAlert } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { Select } from '@/components/ui/select';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { AuditEvent } from '@/lib/api/types';
import { cn } from '@/lib/cn';
import type { AuditFilters } from '@/lib/workspaces/api';
import {
  AUDIT_ACTIONS,
  AUDIT_CATEGORIES,
  AUDIT_TARGET_LABEL,
  auditChanges,
  describeAudit,
  displayValue,
  isDenied,
  targetText,
} from '@/lib/workspaces/audit-format';
import { workspaceErrorMessage } from '@/lib/workspaces/errors';
import { useAudit, useMembers } from '@/lib/workspaces/hooks';
import { can, formatDateTime, relativeTime } from '@/lib/workspaces/model';
import { UserAvatar } from './avatars';
import { useCurrentWorkspace } from './workspace-gate';

interface UiFilters {
  actorId: string;
  category: string;
  action: string;
  from: string; // yyyy-mm-dd, local
  to: string;
  order: 'DESC' | 'ASC';
  /** One page's history (target DOCUMENT), chosen from an event's details. */
  pageId?: string;
}
const EMPTY: UiFilters = {
  actorId: '',
  category: '',
  action: '',
  from: '',
  to: '',
  order: 'DESC',
  pageId: '',
};

/** Local calendar dates → the API's [from, to) instants; `to` includes the whole chosen day. */
export function toApiFilters(f: UiFilters): AuditFilters {
  const startOf = (d: string) => new Date(`${d}T00:00:00`);
  const out: AuditFilters = { order: f.order };
  if (f.actorId) out.actorId = f.actorId;
  if (f.action) out.actions = [f.action];
  else if (f.category) out.category = f.category;
  if (f.pageId) {
    out.targetType = 'DOCUMENT';
    out.targetId = f.pageId;
  }
  if (f.from) out.from = startOf(f.from).toISOString();
  if (f.to) {
    const end = startOf(f.to);
    end.setDate(end.getDate() + 1);
    out.to = end.toISOString();
  }
  return out;
}

/** Keys already rendered elsewhere (changes table, target) aren't repeated as details. */
const SHOWN = new Set(['changes', 'from', 'to']);

export function ActivityPage() {
  const ws = useCurrentWorkspace();
  if (!can(ws, 'VIEW_AUDIT_LOG')) {
    return (
      <EmptyState
        icon={History}
        title="Only admins and the owner can view activity"
        className="mt-8"
      >
        The audit history records who changed what in this workspace.
      </EmptyState>
    );
  }
  return <AuditHistory />;
}

function AuditHistory() {
  const ws = useCurrentWorkspace();
  const [f, setF] = useState<UiFilters>(EMPTY);
  const api = useMemo(() => toApiFilters(f), [f]);
  const rangeError =
    f.from && f.to && f.from > f.to ? 'The start date is after the end date' : null;
  const audit = useAudit(ws.id, api, 25, !rangeError);
  const members = useMembers(ws.id, { query: '', role: '', sort: 'NAME' }, 100);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const set = (patch: Partial<UiFilters>) => setF((x) => ({ ...x, ...patch }));
  const filtered = JSON.stringify({ ...f, order: 'DESC' }) !== JSON.stringify(EMPTY);
  const items = audit.data?.pages.flatMap((p) => p.items) ?? [];
  const actions = Object.entries(AUDIT_ACTIONS).filter(
    ([a]) => !f.category || a.startsWith(`${f.category}.`),
  );
  const toggle = (id: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <div>
      <PageHeader
        title="Activity"
        description="An append-only audit history of changes and refused attempts in this workspace."
      />
      <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-[repeat(3,minmax(0,1fr))_auto_auto]">
        <Select
          aria-label="Filter by person"
          value={f.actorId}
          onChange={(e) => set({ actorId: e.target.value })}
        >
          <option value="">Everyone</option>
          {(members.data?.pages.flatMap((p) => p.items) ?? []).map((m) => (
            <option key={m.userId} value={m.userId}>
              {m.fullName}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Filter by category"
          value={f.category}
          onChange={(e) => set({ category: e.target.value, action: '' })}
        >
          <option value="">All categories</option>
          {AUDIT_CATEGORIES.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Filter by action"
          value={f.action}
          onChange={(e) => set({ action: e.target.value })}
        >
          <option value="">All actions</option>
          {actions.map(([a, label]) => (
            <option key={a} value={a}>
              {label}
            </option>
          ))}
        </Select>
        <div className="flex items-center gap-2 sm:col-span-2 lg:col-span-1">
          <Input
            type="date"
            aria-label="From date"
            value={f.from}
            max={f.to || undefined}
            onChange={(e) => set({ from: e.target.value })}
            className="min-w-0"
          />
          <span className="text-xs text-muted-foreground" aria-hidden="true">
            –
          </span>
          <Input
            type="date"
            aria-label="To date"
            value={f.to}
            min={f.from || undefined}
            onChange={(e) => set({ to: e.target.value })}
            className="min-w-0"
          />
        </div>
        <div className="flex gap-2">
          <Select
            aria-label="Sort order"
            value={f.order}
            onChange={(e) => set({ order: e.target.value as 'DESC' | 'ASC' })}
            className="flex-1 lg:w-36"
          >
            <option value="DESC">Newest first</option>
            <option value="ASC">Oldest first</option>
          </Select>
          {filtered && (
            <Button
              variant="ghost"
              onClick={() => setF((x) => ({ ...EMPTY, order: x.order }))}
              aria-label="Clear filters"
              title="Clear filters"
            >
              <RotateCcw aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      {f.pageId && (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
          <Badge tone="neutral">One page&apos;s history</Badge>
          <span className="text-muted-foreground">
            Events about a single page (titles are never recorded).
          </span>
          <Button variant="ghost" size="sm" onClick={() => set({ pageId: '' })}>
            Show all pages
          </Button>
        </div>
      )}
      {rangeError && (
        <Alert tone="error" className="mb-4">
          {rangeError}
        </Alert>
      )}

      {audit.isPending && !rangeError ? (
        <LoadingRegion label="Loading activity">
          <div className="space-y-2">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-12 rounded-lg" />
            ))}
          </div>
        </LoadingRegion>
      ) : audit.isError && items.length === 0 ? (
        <Alert tone="error" title="We couldn't load the activity">
          <p>{workspaceErrorMessage(audit.error)}</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => audit.refetch()}>
            Try again
          </Button>
        </Alert>
      ) : items.length === 0 ? (
        <EmptyState icon={History} title={filtered ? 'No matching events' : 'No activity yet'}>
          {filtered
            ? 'Try widening the filters.'
            : 'Changes to this workspace will be recorded here.'}
        </EmptyState>
      ) : (
        <div
          className={cn(
            'overflow-hidden rounded-xl border border-border bg-surface shadow-xs',
            audit.isFetching && !audit.isFetchingNextPage && 'opacity-70',
          )}
        >
          <table className="w-full text-sm">
            <caption className="sr-only">Audit events</caption>
            <thead className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="w-8 px-2 py-2.5">
                  <span className="sr-only">Details</span>
                </th>
                <th scope="col" className="px-3 py-2.5 font-medium">
                  Event
                </th>
                <th scope="col" className="hidden px-3 py-2.5 font-medium md:table-cell">
                  Target
                </th>
                <th scope="col" className="px-3 py-2.5 text-right font-medium">
                  Time
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {items.map((e) => (
                <EventRow
                  key={e.id}
                  e={e}
                  open={expanded.has(e.id)}
                  onToggle={() => toggle(e.id)}
                  onPageHistory={
                    e.target?.type === 'DOCUMENT' && e.target.id && e.target.id !== f.pageId
                      ? () => set({ pageId: e.target!.id!, category: '', action: '' })
                      : undefined
                  }
                />
              ))}
            </tbody>
          </table>
          {audit.hasNextPage && (
            <div className="border-t border-border p-2 text-center">
              <Button
                variant="ghost"
                size="sm"
                loading={audit.isFetchingNextPage}
                onClick={() => audit.fetchNextPage()}
              >
                Load older events
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function EventRow({
  e,
  open,
  onToggle,
  onPageHistory,
}: {
  e: AuditEvent;
  open: boolean;
  onToggle: () => void;
  onPageHistory?: (() => void) | undefined;
}) {
  const { toast } = useToast();
  const changes = auditChanges(e);
  const extra = Object.entries(e.metadata ?? {}).filter(([k]) => !SHOWN.has(k));
  const actorName = e.actor?.fullName ?? (e.actor ? 'Former member' : 'SyncSpace (system)');
  const detailsId = `event-${e.id}`;
  return (
    <Fragment>
      <tr
        className={cn('cursor-pointer transition-colors hover:bg-muted/30', open && 'bg-muted/30')}
        onClick={onToggle}
      >
        <td className="px-2 py-3 align-top">
          <button
            type="button"
            onClick={(ev) => {
              ev.stopPropagation();
              onToggle();
            }}
            aria-expanded={open}
            aria-controls={detailsId}
            aria-label={open ? 'Hide details' : 'Show details'}
            className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {open ? (
              <ChevronDown className="size-4" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-4" aria-hidden="true" />
            )}
          </button>
        </td>
        <td className="px-3 py-3">
          <div className="flex items-start gap-2.5">
            {isDenied(e.action) ? (
              <span
                className="flex size-6 shrink-0 items-center justify-center rounded-full bg-danger/10 text-danger"
                title="Refused attempt"
              >
                <ShieldAlert className="size-3.5" aria-hidden="true" />
              </span>
            ) : e.actor ? (
              <UserAvatar id={e.actor.id} name={e.actor.fullName} size="sm" />
            ) : (
              <span
                className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-semibold text-muted-foreground"
                aria-hidden="true"
              >
                S
              </span>
            )}
            <div className="min-w-0">
              <p>
                <span className="font-medium">{actorName}</span>{' '}
                <span className="text-muted-foreground">{describeAudit(e)}</span>
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <Badge
                  tone={isDenied(e.action) ? 'danger' : 'neutral'}
                  className="font-mono text-[10px]"
                >
                  {e.action}
                </Badge>
              </div>
            </div>
          </div>
        </td>
        <td className="hidden max-w-48 truncate px-3 py-3 align-top text-muted-foreground md:table-cell">
          {targetText(e.target)}
        </td>
        <td className="whitespace-nowrap px-3 py-3 text-right align-top text-xs text-muted-foreground">
          <time dateTime={e.createdAt} title={formatDateTime(e.createdAt)}>
            {relativeTime(e.createdAt)}
          </time>
        </td>
      </tr>
      {open && (
        <tr id={detailsId} className="bg-muted/20">
          <td />
          <td colSpan={3} className="px-3 pb-4 pt-1">
            <dl className="grid gap-x-6 gap-y-3 text-xs sm:grid-cols-2">
              <Detail label="Time">{formatDateTime(e.createdAt)}</Detail>
              <Detail label="Actor">
                {actorName}
                {e.actor?.username ? ` (@${e.actor.username})` : ''}
              </Detail>
              <Detail label="Target">
                {e.target ? (
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="capitalize">
                      {AUDIT_TARGET_LABEL[e.target.type] ?? e.target.type.toLowerCase()}
                      {e.target.label ? `: ${e.target.label}` : ''}
                    </span>
                    {onPageHistory && (
                      <Button variant="secondary" size="sm" onClick={onPageHistory}>
                        Show this page&apos;s history
                      </Button>
                    )}
                  </span>
                ) : (
                  '—'
                )}
              </Detail>
              <Detail label="Trace ID">
                {e.traceId ? (
                  <span className="flex items-center gap-1.5">
                    <code className="break-all font-mono">{e.traceId}</code>
                    <button
                      type="button"
                      className="rounded p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label="Copy trace ID"
                      onClick={() => {
                        navigator.clipboard?.writeText(e.traceId!).then(
                          () => toast({ tone: 'info', title: 'Trace ID copied' }),
                          () => {},
                        );
                      }}
                    >
                      <Copy className="size-3.5" aria-hidden="true" />
                    </button>
                  </span>
                ) : (
                  '—'
                )}
              </Detail>
            </dl>
            {changes.length > 0 && (
              <table className="mt-4 w-full max-w-xl text-xs">
                <caption className="mb-1.5 text-left font-medium text-muted-foreground">
                  Changes
                </caption>
                <thead className="text-left text-muted-foreground">
                  <tr>
                    <th scope="col" className="py-1 pr-3 font-medium">
                      Field
                    </th>
                    <th scope="col" className="py-1 pr-3 font-medium">
                      Before
                    </th>
                    <th scope="col" className="py-1 font-medium">
                      After
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {changes.map((c) => (
                    <tr key={c.field} className="border-t border-border align-top">
                      <td className="py-1.5 pr-3 font-medium capitalize">{c.field}</td>
                      <td className="break-words py-1.5 pr-3 text-danger line-through decoration-danger/40">
                        {c.from}
                      </td>
                      <td className="break-words py-1.5 text-success">{c.to}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {extra.length > 0 && (
              <dl className="mt-4 grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
                {extra.map(([k, v]) => (
                  <Detail key={k} label={k}>
                    {displayValue(v)}
                  </Detail>
                ))}
              </dl>
            )}
          </td>
        </tr>
      )}
    </Fragment>
  );
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words">{children}</dd>
    </div>
  );
}
