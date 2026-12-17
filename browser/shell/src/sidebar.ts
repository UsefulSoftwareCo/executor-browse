export const defaultSidebarWidth = 220;

export const minSidebarWidth = 180;

export const maxSidebarWidth = (viewportWidth: number) =>
  Math.max(minSidebarWidth, Math.min(380, Math.floor(viewportWidth * 0.45)));

export const clampSidebarWidth = (width: number, viewportWidth: number) =>
  Math.max(minSidebarWidth, Math.min(maxSidebarWidth(viewportWidth), Math.round(width)));

export function sidebarKey(key: string, width: number) {
  if (key === "ArrowLeft" || key === "ArrowRight") {
    return width + (key === "ArrowLeft" ? -12 : 12);
  }

  return key === "Home" || key === "Enter" ? defaultSidebarWidth : undefined;
}
