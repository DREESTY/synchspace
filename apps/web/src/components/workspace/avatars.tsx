import type { IconColor } from '@/lib/api/types';
import { cn } from '@/lib/cn';
import { hueFor, ICON_COLORS, initials } from '@/lib/workspaces/model';

const sizes = {
  xs: 'size-5 rounded text-[10px]',
  sm: 'size-6 rounded-md text-xs',
  md: 'size-8 rounded-lg text-sm',
  lg: 'size-12 rounded-xl text-lg',
  xl: 'size-16 rounded-2xl text-2xl',
} as const;

/** Uploaded image, else emoji on the chosen color, else the name's initial. Decorative. */
export function WorkspaceAvatar({
  name,
  avatarUrl,
  iconEmoji,
  iconColor,
  size = 'md',
  className,
}: {
  name: string;
  avatarUrl?: string | undefined;
  iconEmoji?: string | undefined;
  iconColor?: IconColor | undefined;
  size?: keyof typeof sizes;
  className?: string;
}) {
  const base = cn(
    'flex shrink-0 items-center justify-center overflow-hidden font-semibold',
    sizes[size],
    className,
  );
  if (avatarUrl) {
    // Presigned URL from private storage: next/image's optimizer would need the storage host.
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={avatarUrl} alt="" className={cn(base, 'object-cover')} aria-hidden="true" />;
  }
  return (
    <span
      aria-hidden="true"
      // Drawn with CSS, not text: decoration, never part of a control's visible label (axe
      // label-content-name-mismatch compares a control's text with its name).
      data-initials={iconEmoji ?? initials(name).slice(0, 1)}
      className={cn(
        base,
        'before:content-[attr(data-initials)]',
        iconEmoji ? 'bg-muted' : 'text-white',
      )}
      style={
        iconEmoji
          ? iconColor
            ? { backgroundColor: `color-mix(in oklch, ${ICON_COLORS[iconColor]} 22%, transparent)` }
            : undefined
          : { backgroundColor: ICON_COLORS[iconColor ?? 'INDIGO'] }
      }
    />
  );
}

const userSizes = {
  sm: 'size-6 text-[10px]',
  md: 'size-8 text-xs',
  lg: 'size-10 text-sm',
} as const;

export function UserAvatar({
  id,
  name,
  size = 'md',
  className,
}: {
  id: string;
  name: string | undefined;
  size?: keyof typeof userSizes;
  className?: string;
}) {
  const hue = hueFor(id);
  return (
    <span
      aria-hidden="true"
      data-initials={initials(name)}
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full font-semibold',
        'before:content-[attr(data-initials)]',
        userSizes[size],
        className,
      )}
      style={{
        backgroundColor: `oklch(0.9 0.05 ${hue} / 0.9)`,
        color: `oklch(0.38 0.1 ${hue})`,
      }}
    />
  );
}
