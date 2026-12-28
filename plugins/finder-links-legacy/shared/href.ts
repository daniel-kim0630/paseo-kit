// Which links are local files. The source-position forms are the ones Paseo itself reads as lines.

/** Percent-decodes, or returns the text as it is when it is not percent-encoded. */
export function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const SOURCE_POSITIONS = [
  /#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, // app.ts#L42, #L42C3-L50
  /:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, // app.ts:42, :42:7, :42-50
  /\S\(\d+(?:,\d+)?(?:-\d+(?:,\d+)?)?\)$/, // app.ts(42), but not "Report (2)"
  /\s+lines?\s+\d+(?:-\d+)?$/i, // app.ts line 42
];

export function hasSourcePosition(text: string): boolean {
  // `app.ts:42#anchor` still has a position.
  const beforeHash = text.replace(/#[^#]*$/, "");
  return SOURCE_POSITIONS.some((position) => position.test(text) || position.test(beforeHash));
}

export function isLocalHref(href: string): boolean {
  // Decoded first: Markdown turns `C:\work` into `C:%5Cwork`.
  const text = decode(href.trim());
  // Reject protocol-relative web URLs (`//example.org/...`); explicit UNC uses `\\` or `file://`.
  if (!text || /^[#?]/.test(text) || text.startsWith("//") || hasSourcePosition(text)) {
    return false;
  }
  if (/^(?:file:|[a-z]:[\\/])/i.test(text)) return true;
  return !/^[a-z][a-z0-9+.-]*:/i.test(text) && !text.includes("://");
}

/** The part of a relative link that Paseo can search the workspace for, or null. */
export function searchableName(href: string): string | null {
  const text = decode(href.trim()).replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  return !text || /^(?:\/|~|\.\.(?:\/|$)|[a-z]+:)/i.test(text) ? null : text;
}
