// The only module of the panel that touches the page.

/**
 * Tells whether a panel can be seen. Paseo keeps the panels of other tabs in the page, but hidden.
 * On mobile there is no page, and an open panel counts as seen.
 */
export function watchVisibility(
  element: unknown,
  onChange: (isVisible: boolean) => void,
): () => void {
  if (
    typeof document === "undefined" ||
    typeof IntersectionObserver === "undefined" ||
    !(element instanceof Element)
  ) {
    onChange(true);
    return () => {};
  }
  let isOnScreen = false;
  const tell = () => onChange(isOnScreen && document.visibilityState !== "hidden");
  // Reports once at the start, and again whenever the tab or sidebar around it opens or closes.
  const observer = new IntersectionObserver((entries) => {
    isOnScreen = entries.at(-1)?.isIntersecting ?? false;
    tell();
  });
  observer.observe(element);
  document.addEventListener("visibilitychange", tell);
  return () => {
    observer.disconnect();
    document.removeEventListener("visibilitychange", tell);
  };
}
