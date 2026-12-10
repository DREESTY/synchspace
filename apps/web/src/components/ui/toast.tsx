'use client';

import { CheckCircle2, AlertTriangle, Info, X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { cn } from '@/lib/cn';

type Tone = 'success' | 'error' | 'info';
interface ToastItem {
  id: number;
  tone: Tone;
  title: string;
  description?: string;
}
interface ToastApi {
  toast: (t: { tone?: Tone; title: string; description?: string }) => void;
}

const ToastContext = createContext<ToastApi | null>(null);
const icons = { success: CheckCircle2, error: AlertTriangle, info: Info } as const;
const tones = {
  success: 'text-success',
  error: 'text-danger',
  info: 'text-primary',
} as const;

/**
 * Transient notifications. Rendered in two live regions so screen readers announce errors
 * assertively and everything else politely. Errors stay until dismissed longer (8 s vs 4 s).
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);
  const toast = useCallback<ToastApi['toast']>(
    ({ tone = 'success', title, description }) => {
      const id = nextId.current++;
      setItems((xs) => [
        ...xs.slice(-3),
        { id, tone, title, ...(description ? { description } : {}) },
      ]);
      setTimeout(() => dismiss(id), tone === 'error' ? 8000 : 4000);
    },
    [dismiss],
  );
  const value = useMemo(() => ({ toast }), [toast]);
  const render = (polite: boolean) =>
    items
      .filter((t) => (t.tone === 'error') !== polite)
      .map((t) => {
        const Icon = icons[t.tone];
        return (
          <div
            key={t.id}
            className="pointer-events-auto flex w-full items-start gap-3 rounded-lg border border-border bg-surface px-3.5 py-3 text-sm shadow-lg animate-in"
          >
            <Icon className={cn('mt-0.5 size-4 shrink-0', tones[t.tone])} aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">{t.title}</p>
              {t.description && <p className="mt-0.5 text-muted-foreground">{t.description}</p>}
            </div>
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              className="rounded p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-4" aria-hidden="true" />
              <span className="sr-only">Dismiss</span>
            </button>
          </div>
        );
      });
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="pointer-events-none fixed inset-x-4 bottom-4 z-[60] flex flex-col items-end gap-2 sm:left-auto sm:w-96">
        <div role="status" aria-live="polite" className="contents">
          {render(true)}
        </div>
        <div role="alert" aria-live="assertive" className="contents">
          {render(false)}
        </div>
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>');
  return ctx;
}
