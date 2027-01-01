export const computerSizes: Readonly<
  Record<
    "small" | "default" | "large",
    Readonly<{
      vcpus: number;
      memoryMib: number;
    }>
  >
>;
export const platformContainerResources: Readonly<{
  vcpus: number;
  memoryMib: number;
}>;
export function computerSizeResources(size: keyof typeof computerSizes): {
  vcpus: number;
  memMib: number;
};
export const computerResourceBounds: Readonly<{
  vcpus: number;
  memoryMib: number;
  diskGib: number;
  pidsMax: number;
}>;
/** `Infinity` when no limit was asked for. */
export function boundedRuntimeMs(value?: string | number): number;
export function computerRuntimeExpired(
  startedAt: number,
  now: number,
  maximumRuntimeMs: number,
): boolean;
export function boundedVmResources(input: {
  vcpus: number;
  memMib: number;
  diskGib: number;
  pidsMax: number;
}): { vcpus: number; memMib: number; diskGib: number; pidsMax: number };

export const computerVmExtraMemoryMib: number;
export function computerVmMemoryBytes(size: keyof typeof computerSizes): number;
