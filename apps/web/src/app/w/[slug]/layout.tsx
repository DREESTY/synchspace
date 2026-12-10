import type { ReactNode } from 'react';
import { WorkspaceGate } from '@/components/workspace/workspace-gate';

export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return <WorkspaceGate slug={slug}>{children}</WorkspaceGate>;
}
