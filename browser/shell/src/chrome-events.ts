export function suppressChromeMenu(event: MouseEvent) {
  if (
    event.target === null ||
    !("tagName" in event.target) ||
    (event.target.tagName !== "INPUT" && event.target.tagName !== "TEXTAREA")
  ) {
    event.preventDefault();
  }
}

export function preventChromeZoom(target: Window = window) {
  const options = { passive: false, capture: true };
  const cancel = (event: Event) => event.preventDefault();

  const wheel = (event: WheelEvent) => {
    if (event.ctrlKey) {
      event.preventDefault();
    }
  };

  target.addEventListener("wheel", wheel, options);
  target.addEventListener("gesturestart", cancel, options);
  target.addEventListener("gesturechange", cancel, options);

  return () => {
    target.removeEventListener("wheel", wheel, options);
    target.removeEventListener("gesturestart", cancel, options);
    target.removeEventListener("gesturechange", cancel, options);
  };
}
