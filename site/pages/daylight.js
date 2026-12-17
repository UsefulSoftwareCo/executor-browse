(() => {
  const root = document.documentElement;
  const clamp = value => Math.max(0, Math.min(1, value));
  const set = (name, value) => root.style.setProperty("--sky-" + name, value);
  const radians = Math.PI / 180;

  function solarPosition(now) {
    const latitude = Number(root.dataset.skyLatitude);
    const longitude = Number(root.dataset.skyLongitude);
    if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) return localClock(now);

    // NOAA fractional-year approximation. Longitude is positive east.
    const day = (now - Date.UTC(now.getUTCFullYear(), 0, 1)) / 86400000;
    const year = 2 * Math.PI * (day - 0.5) / 365.25;
    const { sin, cos } = Math;
    const minutes = 229.18 * (0.000075 + 0.001868 * cos(year) - 0.032077 * sin(year)
      - 0.014615 * cos(2 * year) - 0.040849 * sin(2 * year));
    const declination = 0.006918 - 0.399912 * cos(year) + 0.070257 * sin(year)
      - 0.006758 * cos(2 * year) + 0.000907 * sin(2 * year)
      - 0.002697 * cos(3 * year) + 0.00148 * sin(3 * year);
    const angle = ((day % 1 * 360 + minutes / 4 + longitude + 360) % 360 - 180) * radians;
    const base = sin(latitude * radians) * sin(declination);
    const range = cos(latitude * radians) * cos(declination);
    const height = Math.asin(base + range * cos(angle)) / radians;
    const sunset = Math.acos(Math.max(-1, Math.min(1, -base / range)));
    return { height, progress: sunset ? clamp((angle / sunset + 1) / 2) : 0.5 };
  }

  function localClock(now) {
    const year = now.getFullYear();
    const january = new Date(year, 0, 1).getTimezoneOffset();
    const july = new Date(year, 6, 1).getTimezoneOffset();
    // A seasonal clock change suggests a hemisphere. Otherwise use a 12-hour day.
    const day = (Date.UTC(year, now.getMonth(), now.getDate()) - Date.UTC(year, 0, 1)) / 86400000;
    const halfDay = 6 + Math.sign(january - july) * 1.35 * Math.cos((day - 171) * Math.PI * 2 / 365.25);
    const noon = 12 + (Math.max(january, july) - now.getTimezoneOffset()) / 60;
    const hour = now.getHours() + now.getMinutes() / 60 - noon;
    return { height: 10 * (halfDay - Math.abs(hour)), progress: clamp((hour / halfDay + 1) / 2) };
  }

  function smooth(value) {
    const t = clamp(value);
    return t * t * (3 - 2 * t);
  }

  function paint(now) {
    const { height, progress } = solarPosition(now);
    const dusk = smooth(1 - height / 16);
    const night = smooth(-height / 12);
    set("altitude", height);
    set("progress", progress);
    set("dusk", dusk);
    set("night", night);
    set("x", 11 + 78 * progress + "%");
    set("y", 50 - 42 * Math.sin(clamp(height / 60) * Math.PI / 2) + "%");
    set("sun", clamp((height + 2) / 3));
    set("stars", clamp((-height - 3.5) / 8.5));
    set("ember", clamp(1 - Math.abs(height + 1) / 9));
    set("glow", `color-mix(in srgb, #fff9df, #ff8837 ${dusk * 100}%)`);
    set("top", `color-mix(in srgb, color-mix(in srgb, #97d5fe, #443f82 ${dusk * 100}%), #060b24 ${night * 100}%)`);
    const dark = height < 8;
    set("ink", dark ? "#ffffff" : dusk > .48 ? "#06142c" : "#102644");
    set("sub", dark ? "#f6f8ff" : dusk > .25 ? "#06142c" : "#162f52");
    set("shade", dark ? .4 - .21 * night : 0);
    root.toggleAttribute("data-night", night > .5);
    document.dispatchEvent(new Event("skychange"));
  }

  let timer;
  function refresh() {
    clearTimeout(timer);
    const now = new Date();
    paint(now);
    root.dataset.daylight = document.hidden ? "paused" : "running";
    if (!document.hidden) timer = setTimeout(refresh, 60000 - now.getTime() % 60000);
  }
  document.addEventListener("visibilitychange", refresh);
  refresh();
})();
