/**
 * Selects the first valid entry from `npm pack --json`.
 *
 * npm 11 returns an array; npm 12 returns an object keyed by package name.
 * Non-object or malformed results yield undefined.
 *
 * @param {unknown} packed
 * @returns {{ filename: string, files: Array<{ path: string }> } | undefined}
 */
export function selectPackResult(packed) {
  const entries = Array.isArray(packed)
    ? packed
    : packed !== null && typeof packed === "object"
      ? Object.values(packed)
      : [];
  return entries.find(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      typeof entry.filename === "string" &&
      entry.filename !== "" &&
      Array.isArray(entry.files) &&
      entry.files.every(
        (file) =>
          typeof file === "object" &&
          file !== null &&
          typeof file.path === "string",
      ),
  );
}
