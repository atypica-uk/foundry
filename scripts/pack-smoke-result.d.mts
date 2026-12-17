export interface PackResult {
  filename: string;
  files: Array<{ path: string }>;
}

export function selectPackResult(packed: unknown): PackResult | undefined;
