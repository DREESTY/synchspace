'use client';

import { LayoutGrid } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { useAuth } from '@/lib/auth/auth-context';

export function AppHome() {
  const { user } = useAuth();
  const first = user?.fullName.split(/\s+/)[0] ?? 'there';
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Welcome, {first}</h1>
        <p className="mt-1 text-sm text-muted-foreground">You&apos;re signed in to SyncSpace.</p>
      </div>
      <Card className="flex flex-col items-center gap-3 px-6 py-16 text-center">
        <span className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <LayoutGrid className="size-6" aria-hidden="true" />
        </span>
        <h2 className="font-medium">No workspaces yet</h2>
        <p className="max-w-sm text-sm text-muted-foreground">
          Workspaces, documents and projects will appear here.
        </p>
      </Card>
    </div>
  );
}
