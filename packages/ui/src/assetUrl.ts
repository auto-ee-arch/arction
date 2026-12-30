export function resolveSafeRelativeAssetUrl(
  baseDir: string,
  relPath: string,
): string {
  const trimmed = relPath.trim();
  if (
    !trimmed ||
    trimmed.startsWith("/") ||
    trimmed.includes("://") ||
    trimmed.startsWith("//")
  ) {
    throw new Error(`Unsafe relative asset path: ${relPath}`);
  }
  const cleanRel = trimmed.replace(/^\.\/+/, "");
  const segments = cleanRel.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error(`Unsafe relative asset path: ${relPath}`);
  }
  const cleanBase = baseDir.endsWith("/") ? baseDir : `${baseDir}/`;
  return `${cleanBase}${cleanRel}`;
}
