import type { JSX } from 'preact';

export interface IconProps {
  size?: number;
  class?: string;
}

const baseProps = (size = 16, cls?: string) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.75,
  'stroke-linecap': 'round' as const,
  'stroke-linejoin': 'round' as const,
  'aria-hidden': true,
  class: cls ? `hp-icon ${cls}` : 'hp-icon',
});

export function IconPrismBrand({ size = 24, class: cls }: IconProps): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" class={cls}>
      <polygon
        points="11,3 18.8,19 3.2,19"
        stroke="var(--hp-accent-bright, var(--hp-accent))"
        stroke-width="1.75"
        stroke-linejoin="round"
        fill="color-mix(in oklch, var(--hp-accent) 20%, transparent)"
      />
      <line x1="1.5" y1="13.8" x2="6.6" y2="12" stroke="var(--hp-fg)" stroke-width="1.6" stroke-linecap="round" />
      <line x1="14.5" y1="10.8" x2="22" y2="8.6" stroke="var(--prism-system)" stroke-width="1.6" stroke-linecap="round" />
      <line x1="15.8" y1="13.4" x2="22.5" y2="13.4" stroke="var(--prism-tools)" stroke-width="1.6" stroke-linecap="round" />
      <line x1="17" y1="16" x2="22" y2="18.2" stroke="var(--hp-gold)" stroke-width="1.6" stroke-linecap="round" />
    </svg>
  );
}

export function IconGrid({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.8" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.8" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.8" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.8" />
    </svg>
  );
}

export function IconList({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M8 6h12M8 12h12M8 18h12" />
      <circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconRefresh({ size = 15, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M20 11a8.1 8.1 0 0 0-15.5-2M4 4v5h5" />
      <path d="M4 13a8.1 8.1 0 0 0 15.5 2M20 20v-5h-5" />
    </svg>
  );
}

export function IconArrowLeft({ size = 15, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M19 12H5" />
      <path d="m11 6-6 6 6 6" />
    </svg>
  );
}

export function IconChevronRight({ size = 14, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

export function IconChevronDown({ size = 14, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function IconSearch({ size = 15, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.8-3.8" />
    </svg>
  );
}

export function IconTokens({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <ellipse cx="12" cy="6.5" rx="7.5" ry="3" />
      <path d="M4.5 6.5v5.5c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V6.5" />
      <path d="M4.5 12v5.5c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V12" />
    </svg>
  );
}

export function IconZap({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M13.2 2.8 4.8 13.4h6.4l-1.4 7.8 9.4-10.6h-6.4l.4-7.8Z" />
    </svg>
  );
}

export function IconLayers({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="m12 3 9 4.8-9 4.8-9-4.8L12 3Z" />
      <path d="m3 12.2 9 4.8 9-4.8" />
      <path d="m3 16.6 9 4.8 9-4.8" />
    </svg>
  );
}

export function IconMessage({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M5 18.5 3.5 21V6.5A2.5 2.5 0 0 1 6 4h12a2.5 2.5 0 0 1 2.5 2.5v8.5a2.5 2.5 0 0 1-2.5 2.5H7.2L5 18.5Z" />
    </svg>
  );
}

export function IconWrench({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M14.7 6.3a4.5 4.5 0 0 0-5.8 5.8l-5.1 5.1a1.6 1.6 0 1 0 2.3 2.3l5.1-5.1a4.5 4.5 0 0 0 5.8-5.8l-2.6 2.6-2.3-2.3 2.6-2.6Z" />
    </svg>
  );
}

export function IconClock({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3.2 2" />
    </svg>
  );
}

export function IconDollar({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M12 3v18" />
      <path d="M16 7.5c0-1.7-1.8-3-4-3s-4 1.3-4 3 1.5 2.5 4 3.2 4 1.5 4 3.3-1.8 3-4 3-4-1.3-4-3" />
    </svg>
  );
}

export function IconGauge({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M4.6 17.5a8.5 8.5 0 1 1 14.8 0" />
      <path d="M12 13.5 16.2 9" />
      <circle cx="12" cy="14" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconActivity({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M3 12h4l2.5-6.5 4.5 13 2.5-6.5H21" />
    </svg>
  );
}

export function IconFile({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M14 3.5H7A2 2 0 0 0 5 5.5v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5L14 3.5Z" />
      <path d="M14 3.5v5h5" />
    </svg>
  );
}

export function IconTerminal({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="m7.5 9.5 3 2.5-3 2.5" />
      <path d="M12.5 14.5h4" />
    </svg>
  );
}

export function IconShield({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M12 3.2 5 6.2v5.4c0 4.5 3 7.8 7 9.2 4-1.4 7-4.7 7-9.2V6.2l-7-3Z" />
      <path d="m9.2 12 1.9 1.9 3.8-4" />
    </svg>
  );
}

export function IconUsers({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <circle cx="9" cy="8.5" r="3" />
      <path d="M3.5 19a5.5 5.5 0 0 1 11 0" />
      <circle cx="16.5" cy="9.5" r="2.3" />
      <path d="M15.8 14.5a4.5 4.5 0 0 1 4.7 4.5" />
    </svg>
  );
}

export function IconSparkles({ size = 16, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M12 3.5 13.9 9.1 19.5 11l-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9L12 3.5Z" />
    </svg>
  );
}

export function IconSliders({ size = 15, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  );
}

export function IconGlobe({ size = 15, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.8 12h16.4" />
      <path d="M12 3.5a12.5 12.5 0 0 1 0 17 12.5 12.5 0 0 1 0-17Z" />
    </svg>
  );
}

export function IconAlert({ size = 15, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M10.4 4.5 3.3 17a1.8 1.8 0 0 0 1.6 2.7h14.2a1.8 1.8 0 0 0 1.6-2.7L13.6 4.5a1.8 1.8 0 0 0-3.2 0Z" />
      <path d="M12 9.5v4" />
      <circle cx="12" cy="16.2" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconX({ size = 15, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

export function IconCalendar({ size = 15, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <rect x="3.5" y="5" width="17" height="15.5" rx="2.2" />
      <path d="M8 3.2V6.8M16 3.2V6.8M3.5 9.8h17" />
    </svg>
  );
}

export function IconExternal({ size = 14, class: cls }: IconProps): JSX.Element {
  return (
    <svg {...baseProps(size, cls)}>
      <path d="M14 5h5v5" />
      <path d="M19 5 11 13" />
      <path d="M17 13v5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 5 18V9A1.5 1.5 0 0 1 6.5 7.5h5" />
    </svg>
  );
}
