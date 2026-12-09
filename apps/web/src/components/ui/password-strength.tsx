import { passwordStrength } from '@syncspace/shared';
import { cn } from '@/lib/cn';

const LABELS = ['', 'Too short', 'Fair', 'Good', 'Strong'] as const;
const COLORS = ['bg-muted', 'bg-danger', 'bg-warning', 'bg-success/70', 'bg-success'] as const;

/** Visual hint only; the server's password policy is authoritative. */
export function PasswordStrength({ password }: { password: string }) {
  const score = passwordStrength(password);
  if (score === 0) return <span>Use 12 or more characters. A few unrelated words work well.</span>;
  return (
    <span className="flex items-center gap-2">
      <span className="flex flex-1 gap-1" aria-hidden="true">
        {[1, 2, 3, 4].map((i) => (
          <span
            key={i}
            className={cn('h-1 flex-1 rounded-full', i <= score ? COLORS[score] : 'bg-muted')}
          />
        ))}
      </span>
      <span aria-live="polite">Strength: {LABELS[score]}</span>
    </span>
  );
}
