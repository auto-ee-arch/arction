import type { NetworkEntity } from "./types";

export type BusProtocol = "can" | "can_fd" | "lin";

export function busProtocol(
  network: Pick<NetworkEntity, "technology" | "topology"> | undefined | null,
): BusProtocol | null {
  if (!network) return null;
  if (network.topology && network.topology !== "bus") return null;
  const tech = network.technology?.trim().toLowerCase() ?? "";
  if (tech === "lin") return "lin";
  if (tech === "can_fd" || tech === "canfd" || tech === "can-fd") return "can_fd";
  if (tech === "can") return "can";
  return null;
}

export function isFrameBusNetwork(
  network: Pick<NetworkEntity, "technology" | "topology"> | undefined | null,
): boolean {
  return busProtocol(network) !== null;
}

export function isLinBusNetwork(
  network: Pick<NetworkEntity, "technology" | "topology"> | undefined | null,
): boolean {
  return busProtocol(network) === "lin";
}

export function isCanBusNetwork(
  network: Pick<NetworkEntity, "technology" | "topology"> | undefined | null,
): boolean {
  const proto = busProtocol(network);
  return proto === "can" || proto === "can_fd";
}

export const CAN_CLASSIC_MAX_LENGTH_BYTES = 8;
export const CAN_FD_DLC_LENGTHS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64] as const;

export function canDlcCode(lengthBytes: number): number {
  return (CAN_FD_DLC_LENGTHS as readonly number[]).indexOf(lengthBytes);
}

export function isValidCanLength(lengthBytes: number, fd: boolean): boolean {
  if (!Number.isInteger(lengthBytes) || lengthBytes < 0) return false;
  if (fd) {
    return (CAN_FD_DLC_LENGTHS as readonly number[]).includes(lengthBytes);
  }
  return lengthBytes <= CAN_CLASSIC_MAX_LENGTH_BYTES;
}
