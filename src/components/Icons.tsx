import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

function iconProps({ className, ...rest }: IconProps) {
  return {
    viewBox: "0 0 16 16",
    fill: "none",
    "aria-hidden": true,
    focusable: false,
    className: className ? `icon ${className}` : "icon",
    ...rest,
  } as const;
}

const stroke = {
  stroke: "currentColor",
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

export function ChevronDownIcon(props: IconProps) {
  return (
    <svg {...iconProps(props)}>
      <path d="M4.25 6.25 8 10l3.75-3.75" strokeWidth={1.7} {...stroke} />
    </svg>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <svg {...iconProps(props)}>
      <path d="M6.25 4.25 10 8l-3.75 3.75" strokeWidth={1.7} {...stroke} />
    </svg>
  );
}

export function ChevronLeftIcon(props: IconProps) {
  return (
    <svg {...iconProps(props)}>
      <path d="M9.75 4.25 6 8l3.75 3.75" strokeWidth={1.7} {...stroke} />
    </svg>
  );
}

/** Up/down chevrons, like a macOS pop-up button. */
export function ChevronUpDownIcon(props: IconProps) {
  return (
    <svg {...iconProps(props)}>
      <path d="M5.25 6.1 8 3.5l2.75 2.6M5.25 9.9 8 12.5l2.75-2.6" strokeWidth={1.5} {...stroke} />
    </svg>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <svg {...iconProps(props)}>
      <path
        d="M5 3.95v8.1c0 .62.68 1 1.21.67l6.43-4.05a.79.79 0 0 0 0-1.34L6.21 3.28C5.68 2.95 5 3.33 5 3.95Z"
        fill="currentColor"
      />
    </svg>
  );
}

export function StopIcon(props: IconProps) {
  return (
    <svg {...iconProps(props)}>
      <rect x="4.25" y="4.25" width="7.5" height="7.5" rx="1.6" fill="currentColor" />
    </svg>
  );
}

/** A ticked box over a list line: pick several items. */
export function SelectManyIcon(props: IconProps) {
  return (
    <svg {...iconProps(props)}>
      <rect x="2.25" y="2.25" width="7.5" height="7.5" rx="2" strokeWidth={1.5} {...stroke} />
      <path d="M4.2 6.1 5.5 7.4 7.9 4.8" strokeWidth={1.5} {...stroke} />
      <path d="M12.25 6h1.5M3 13.25h10.75" strokeWidth={1.5} {...stroke} />
    </svg>
  );
}

export function GripIcon(props: IconProps) {
  return (
    <svg {...iconProps({ viewBox: "0 0 10 16", ...props })}>
      <g fill="currentColor">
        <circle cx="3" cy="3.5" r="1.15" />
        <circle cx="7" cy="3.5" r="1.15" />
        <circle cx="3" cy="8" r="1.15" />
        <circle cx="7" cy="8" r="1.15" />
        <circle cx="3" cy="12.5" r="1.15" />
        <circle cx="7" cy="12.5" r="1.15" />
      </g>
    </svg>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <svg {...iconProps(props)}>
      <path d="M3.6 8.4 6.5 11.2 12.4 4.9" strokeWidth={2} {...stroke} />
    </svg>
  );
}

export function CrossIcon(props: IconProps) {
  return (
    <svg {...iconProps(props)}>
      <path d="M4.75 4.75l6.5 6.5M11.25 4.75l-6.5 6.5" strokeWidth={1.8} {...stroke} />
    </svg>
  );
}
