import type { ReactNode } from 'react';
import { Card } from '@/components/ui/card';
import { Logo } from '@/components/logo';

/** Centered single-card layout for the signed-out pages. */
export function AuthShell({
  title,
  description,
  children,
  footer,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-10 sm:py-16">
      <div className="mb-8">
        <Logo />
      </div>
      <main id="main" className="w-full max-w-[420px]">
        <Card className="p-6 sm:p-8">
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{title}</h1>
          {description && <p className="mt-1.5 text-sm text-muted-foreground">{description}</p>}
          <div className="mt-6">{children}</div>
        </Card>
        {footer && <div className="mt-6 text-center text-sm text-muted-foreground">{footer}</div>}
      </main>
    </div>
  );
}
