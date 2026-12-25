import type { NodeKind } from "@arction/ui";

export interface SelectOption {
  value: string;
  label: string;
}

export interface PhyStandard {
  value: string;
  label: string;
  bandwidthMbps: number;
}

export type KnownPortTechnology =
  | "ethernet"
  | "can_fd"
  | "can"
  | "lin"
  | "flexray"
  | "gmsl"
  | "lvds";

export interface PortTechnologySpec {
  value: KnownPortTechnology;
  label: string;
  defaultPrefix: string;
  defaultPhy: string;
  phyStandards: ReadonlyArray<PhyStandard>;
}

export const NODE_KIND_OPTIONS: ReadonlyArray<NodeKind> = [
  "central_compute",
  "zone_controller",
  "ecu",
  "gateway",
  "switch",
  "sensor",
  "actuator",
  "pdu",
];

export const BUS_NETWORK_TECHNOLOGY_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: "can_fd", label: "CAN-FD" },
  { value: "can", label: "CAN" },
  { value: "lin", label: "LIN" },
  { value: "flexray", label: "FlexRay" },
];

export const PORT_TECHNOLOGY_CATALOG: Readonly<
  Record<KnownPortTechnology, PortTechnologySpec>
> = {
  ethernet: {
    value: "ethernet",
    label: "Ethernet",
    defaultPrefix: "eth",
    defaultPhy: "1000BASE-T1",
    phyStandards: [
      { value: "10BASE-T1S", label: "10BASE-T1S (10 Mbps)", bandwidthMbps: 10 },
      { value: "100BASE-T1", label: "100BASE-T1 (100 Mbps)", bandwidthMbps: 100 },
      { value: "100BASE-TX", label: "100BASE-TX (100 Mbps)", bandwidthMbps: 100 },
      { value: "1000BASE-T1", label: "1000BASE-T1 (1 Gbps)", bandwidthMbps: 1000 },
      { value: "2.5GBASE-T1", label: "2.5GBASE-T1 (2.5 Gbps)", bandwidthMbps: 2500 },
      { value: "5GBASE-T1", label: "5GBASE-T1 (5 Gbps)", bandwidthMbps: 5000 },
      { value: "10GBASE-T1", label: "10GBASE-T1 (10 Gbps)", bandwidthMbps: 10000 },
      { value: "10GBASE-KR", label: "10GBASE-KR (10 Gbps)", bandwidthMbps: 10000 },
      { value: "RGMII", label: "RGMII (1 Gbps)", bandwidthMbps: 1000 },
      { value: "SGMII", label: "SGMII (1 Gbps)", bandwidthMbps: 1000 },
      { value: "XFI", label: "XFI (10 Gbps)", bandwidthMbps: 10000 },
    ],
  },
  can_fd: {
    value: "can_fd",
    label: "CAN-FD",
    defaultPrefix: "canfd",
    defaultPhy: "CAN-FD-5M",
    phyStandards: [
      { value: "CAN-FD-2M", label: "CAN-FD 2M (2 Mbps)", bandwidthMbps: 2 },
      { value: "CAN-FD-5M", label: "CAN-FD 5M (5 Mbps)", bandwidthMbps: 5 },
      { value: "CAN-FD-8M", label: "CAN-FD 8M (8 Mbps)", bandwidthMbps: 8 },
    ],
  },
  can: {
    value: "can",
    label: "CAN",
    defaultPrefix: "can",
    defaultPhy: "HS-CAN-500k",
    phyStandards: [
      { value: "HS-CAN-500k", label: "HS-CAN 500k (0.5 Mbps)", bandwidthMbps: 0.5 },
      { value: "HS-CAN-1M", label: "HS-CAN 1M (1 Mbps)", bandwidthMbps: 1 },
      { value: "LS-CAN-125k", label: "LS-CAN 125k (0.125 Mbps)", bandwidthMbps: 0.125 },
    ],
  },
  lin: {
    value: "lin",
    label: "LIN",
    defaultPrefix: "lin",
    defaultPhy: "LIN-2.1",
    phyStandards: [
      { value: "LIN-2.1", label: "LIN 2.1 (19.2 kbps)", bandwidthMbps: 0.0192 },
      { value: "LIN-2.2", label: "LIN 2.2 (20 kbps)", bandwidthMbps: 0.02 },
    ],
  },
  flexray: {
    value: "flexray",
    label: "FlexRay",
    defaultPrefix: "fr",
    defaultPhy: "FlexRay-10M",
    phyStandards: [
      { value: "FlexRay-10M", label: "FlexRay 10M (10 Mbps)", bandwidthMbps: 10 },
      { value: "FlexRay-5M", label: "FlexRay 5M (5 Mbps)", bandwidthMbps: 5 },
    ],
  },
  gmsl: {
    value: "gmsl",
    label: "GMSL SerDes",
    defaultPrefix: "gmsl",
    defaultPhy: "GMSL2",
    phyStandards: [
      { value: "GMSL1", label: "GMSL1 (3 Gbps)", bandwidthMbps: 3000 },
      { value: "GMSL2", label: "GMSL2 (6 Gbps)", bandwidthMbps: 6000 },
      { value: "GMSL3", label: "GMSL3 (12 Gbps)", bandwidthMbps: 12000 },
    ],
  },
  lvds: {
    value: "lvds",
    label: "LVDS",
    defaultPrefix: "lvds",
    defaultPhy: "LVDS-3G",
    phyStandards: [
      { value: "LVDS-1.5G", label: "LVDS 1.5G (1.5 Gbps)", bandwidthMbps: 1500 },
      { value: "LVDS-3G", label: "LVDS 3G (3 Gbps)", bandwidthMbps: 3000 },
      { value: "FPD-Link-III", label: "FPD-Link III (4 Gbps)", bandwidthMbps: 4000 },
      { value: "FPD-Link-IV", label: "FPD-Link IV (7.5 Gbps)", bandwidthMbps: 7500 },
    ],
  },
};

const PORT_TECHNOLOGY_LIST: ReadonlyArray<PortTechnologySpec> = Object.values(
  PORT_TECHNOLOGY_CATALOG,
);

export const PORT_TECHNOLOGY_OPTIONS: ReadonlyArray<SelectOption> =
  PORT_TECHNOLOGY_LIST.map(({ value, label }) => ({ value, label }));

const ALL_PHY_STANDARDS: ReadonlyArray<PhyStandard> =
  PORT_TECHNOLOGY_LIST.flatMap((spec) => spec.phyStandards);

const PHY_BANDWIDTH_LOOKUP = new Map<string, number>(
  ALL_PHY_STANDARDS.map((std) => [std.value, std.bandwidthMbps]),
);

export function normalizePortTechnology(
  raw?: string,
): KnownPortTechnology | null {
  const key = (raw ?? "").trim().toLowerCase();
  return key in PORT_TECHNOLOGY_CATALOG ? (key as KnownPortTechnology) : null;
}

export function defaultPortPrefixForTechnology(technology: string): string {
  const known = normalizePortTechnology(technology);
  return known ? PORT_TECHNOLOGY_CATALOG[known].defaultPrefix : "port";
}

export function defaultPhyForTechnology(technology: string): string {
  const known = normalizePortTechnology(technology);
  return known ? PORT_TECHNOLOGY_CATALOG[known].defaultPhy : "";
}

export function phyStandardsForTechnology(
  technology?: string,
): ReadonlyArray<PhyStandard> {
  const known = normalizePortTechnology(technology);
  return known ? PORT_TECHNOLOGY_CATALOG[known].phyStandards : ALL_PHY_STANDARDS;
}

export function defaultBandwidthForPhy(phy?: string): number | undefined {
  const key = (phy ?? "").trim();
  if (!key) return undefined;
  return PHY_BANDWIDTH_LOOKUP.get(key);
}

export function portTechnologyOptions(currentTech?: string): SelectOption[] {
  const trimmed = (currentTech ?? "").trim();
  const base: SelectOption[] = [
    { value: "", label: "(none)" },
    ...PORT_TECHNOLOGY_OPTIONS,
  ];
  if (trimmed && !PORT_TECHNOLOGY_OPTIONS.some((o) => o.value === trimmed)) {
    base.push({ value: trimmed, label: trimmed });
  }
  return base;
}

export function portPhyOptions(
  technology?: string,
  currentPhy?: string,
): SelectOption[] {
  const standards = phyStandardsForTechnology(technology);
  const trimmed = (currentPhy ?? "").trim();
  const base: SelectOption[] = [
    { value: "", label: "(none)" },
    ...standards.map((s) => ({ value: s.value, label: s.label })),
  ];
  if (trimmed && !standards.some((s) => s.value === trimmed)) {
    base.push({ value: trimmed, label: trimmed });
  }
  return base;
}
