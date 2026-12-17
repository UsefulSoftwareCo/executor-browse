(() => {
  const study = document.querySelector("#browser-demo");
  const $ = (selector) => study.querySelector(selector);
  const all = (selector) => [...study.querySelectorAll(selector)];
  const icon = (id) => '<svg aria-hidden="true" viewBox="0 0 24 24"><use href="#' + id + '"/></svg>';
  const sites = { amazon: "Amazon", reddit: "Reddit", youtube: "YouTube", home: "New tab" };
  const domain = (key) => (key === "home" ? "squishy.software" : key + ".com");
  const mark = (key) =>
    key === "home" ? '<svg viewBox="0 0 48 48"><use href="#pip"/></svg>' : icon(key + "-mark");
  const defaults = ["amazon", "reddit", "youtube"];
  const tabs = [...defaults];
  let visits = [...defaults];
  const choices = defaults
    .map((k) => '<button data-open="' + k + '">' + mark(k) + sites[k] + "</button>")
    .join("");
  $(".shortcuts").innerHTML = choices;
  const colors = [
    ["Lavender", "#b997ff", 0],
    ["Rose", "#ffa5cc", 60],
    ["Sky", "#8ec8ff", -45],
    ["Mint", "#77dcc6", -112],
  ];
  $(".colors").innerHTML = colors
    .map(
      ([label, color], i) =>
        '<button aria-label="' +
        label +
        '" title="' +
        label +
        '" data-color="' +
        i +
        '" style="--tone:' +
        color +
        '"></button>',
    )
    .join("");
  let active,
    color = 0,
    voted = false,
    cart = colors.map(() => 0);
  const trail = [];
  let index = -1;
  const panel = $(".mini-popover");
  let opener;
  function show(title, body) {
    opener = document.activeElement;
    $(".contents").innerHTML = "<strong>" + title + "</strong>" + body;
    panel.hidden = false;
    $(".dismiss").focus({ preventScroll: true });
  }
  function hide() {
    if (panel.hidden) return;
    panel.hidden = true;
    opener?.focus({ preventScroll: true });
  }
  function log(message) {
    const text = $(".log");
    text.textContent = message;
    text.classList.remove("flash");
    void text.offsetWidth;
    text.classList.add("flash");
  }
  function shop() {
    $("#devices").style.setProperty("--toy", (active === "amazon" ? colors[color][2] : 0) + "deg");
    all("[data-color]").forEach((el, i) => el.setAttribute("aria-pressed", i === color));
    const total = cart.reduce((a, b) => a + b, 0);
    $(".qty").textContent = total;
    all(".add").forEach((b) => (b.textContent = cart[color] ? "Added ✓ (" + cart[color] + ")" : "Add to Cart"));
  }
  function vote() {
    all("[data-action=vote]").forEach((b) => {
      b.setAttribute("aria-pressed", voted);
      b.querySelector("b").textContent = 248 + Number(voted);
    });
  }
  const seek = $(".controls-film input");
  const skies = all(".daylight canvas");
  let playing = false,
    seconds = 0,
    raf,
    last;
  function filmFrame() {
    const t = seconds / 17;
    const clock = "0:" + String(Math.floor(seconds)).padStart(2, "0");
    seek.value = seconds;
    seek.style.setProperty("--pos", seconds * 5 + "%");
    $(".timecode").textContent = clock + " / 0:20";
    $(".phone-action time").textContent = clock;
    $("#devices").style.setProperty("--jump", -11 * Math.abs(Math.sin(seconds * 1.6)) + "%");
    for (const canvas of skies) {
      canvas.dataset.progress = Math.min(1, t);
      canvas.dataset.elevation = 1 + 42 * Math.sin(Math.PI * t);
      canvas.dataset.filmTime = seconds * 4;
      canvas.dispatchEvent(new Event("filmframe"));
    }
  }
  function tick(now) {
    if (now - last >= 45) {
      seconds = Math.min(20, seconds + (now - last) / 1000);
      last = now;
      filmFrame();
      if (seconds >= 20) return play(false);
    }
    raf = requestAnimationFrame(tick);
  }
  function play(on) {
    cancelAnimationFrame(raf);
    playing = on;
    if (on) {
      if (seconds >= 20) seconds = 0;
      last = performance.now();
      raf = requestAnimationFrame(tick);
    }
    all("[data-action=play]").forEach((b) => {
      b.setAttribute("aria-label", playing ? "Pause film" : "Play film");
      b.querySelector("use").setAttribute("href", playing ? "#pause" : "#play");
    });
    log(playing ? "Playback synced" : seconds >= 20 ? "Film finished" : "Playback paused");
  }
  seek.oninput = () => {
    seconds = seek.valueAsNumber;
    last = performance.now();
    filmFrame();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && playing) play(false);
  });
  function leaveFilm() {
    play(false);
    $("#devices").style.removeProperty("--jump");
    for (const canvas of skies) {
      for (const key of ["elevation", "progress", "filmTime"]) delete canvas.dataset[key];
      canvas.dispatchEvent(new Event("filmframe"));
    }
  }
  function render() {
    $(".tab-list").innerHTML = tabs
      .map(
        (k) =>
          '<div class="sim-tab ' +
          (active === k ? "current" : "") +
          '">' +
          '<button id="tab-' +
          k +
          '" role="tab" aria-selected="' +
          (active === k) +
          '" tabindex="' +
          (active === k ? 0 : -1) +
          '" data-open="' +
          k +
          '">' +
          mark(k) +
          "<span>" +
          sites[k] +
          "</span></button>" +
          '<button class="close" aria-label="Close ' +
          sites[k] +
          '" data-close="' +
          k +
          '">' +
          icon("cross") +
          "</button></div>",
      )
      .join("");
    $(".linux-history").innerHTML = visits
      .map(
        (k) =>
          '<button class="' +
          (active === k ? "current" : "") +
          '" data-open="' +
          k +
          '">' +
          mark(k) +
          domain(k) +
          "</button>",
      )
      .join("");
    $(".screen[role=tabpanel]").setAttribute("aria-labelledby", "tab-" + active);
    all(".back").forEach((b) => (b.disabled = index === 0));
    all(".forward").forEach((b) => (b.disabled = index === trail.length - 1));
    all("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== active));
    study.dataset.site = active;
    $(".address span").textContent = $(".url").textContent = domain(active);
    const [brand, title, actions] = {
      amazon: [
        $(".amz-logo").outerHTML,
        "Pip the Squishy Stress Toy",
        '<button class="add" data-action="add"></button>',
      ],
      reddit: [mark("reddit") + "reddit", $(".post strong").textContent, $(".post-actions").innerHTML],
      youtube: [
        mark("youtube") + "YouTube",
        "A day with Pip",
        '<button data-action="play" aria-label="Play film">' + icon("play") + "<time></time> / 0:20</button>",
      ],
      home: ["", "", ""],
    }[active];
    $(".tiny-head").innerHTML = brand;
    $(".tiny-title").textContent = title;
    $(".phone-action").innerHTML = actions;
    shop();
    vote();
    if (active === "youtube") {
      filmFrame();
      play(playing);
    }
    log("3 devices in sync");
  }
  function open(key, navigation = "visit") {
    if (!Object.hasOwn(sites, key)) return;
    hide();
    if (active === "youtube" && key !== active) leaveFilm();
    if (!tabs.includes(key)) tabs.push(key);
    if (navigation !== "close" && key !== "home") visits = [key, ...visits.filter((site) => site !== key)];
    if (navigation !== "traverse" && key !== active) trail.splice(++index, Infinity, key);
    active = key;
    render();
    if (location.protocol === "https:" && (active !== "amazon" || Object.hasOwn(sites, location.hash.slice(1))))
      history.replaceState(null, "", "#" + key);
  }
  function close(key) {
    const i = tabs.indexOf(key);
    tabs.splice(i, 1);
    open(active === key ? tabs[Math.min(i, tabs.length - 1)] || "home" : active, "close");
    $(".current [role=tab]").focus({ preventScroll: true });
  }
  function cartPanel() {
    const items = cart
      .map((n, i) => (n ? "<p>" + n + " × " + colors[i][0] + " Pip · $" + (14.99 * n).toFixed(2) + "</p>" : ""))
      .join("");
    show(
      "Demo cart",
      items ? items + '<button data-action="clear">Empty cart</button>' : "<p>Your cart is empty.</p>",
    );
  }
  study.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const { open: key, close: remove, color: tone, action } = b.dataset;
    if (key) {
      const isTab = b.matches("[role=tab]");
      open(key);
      if (isTab) $(".current [role=tab]").focus({ preventScroll: true });
    } else if (remove) close(remove);
    else if (b.matches(".back")) open(trail[--index], "traverse");
    else if (b.matches(".forward")) open(trail[++index], "traverse");
    else if (b.matches(".plus")) open("home");
    else if (b.matches(".reload")) {
      if (active === "youtube") {
        play(false);
        seconds = 0;
      }
      open(active);
      log("Tab refreshed");
    } else if (b.matches(".dismiss")) hide();
    else if (b.matches(".address,.phone-tabs")) show("Open a demo tab", choices);
    else if (b.matches(".synced")) show("Synced history", "<p>Laptop</p><p>Phone</p><p>Linux box</p>");
    else if (tone !== undefined) {
      color = Number(tone);
      shop();
      log(colors[color][0] + " selected");
    } else if (action === "add") {
      cart[color]++;
      shop();
      log("Cart updated");
    } else if (action === "cart") cartPanel();
    else if (action === "clear") {
      cart.fill(0);
      shop();
      hide();
      log("Cart emptied");
    } else if (action === "search")
      show(
        "Results for “squishy”",
        '<button data-open="amazon">' + mark("home") + "Pip the Squishy Stress Toy · $14.99</button>",
      );
    else if (action === "vote") {
      voted = !voted;
      vote();
      log(voted ? "Upvoted" : "Vote removed");
    } else if (action === "comments")
      show("2 comments", "<p>Can I squish it?</p><p>Yep! Grab Pip and give it a stretch.</p>");
    else if (action === "play") play(!playing);
  });
  document.addEventListener("pointerdown", (e) => {
    if (!panel.contains(e.target)) hide();
  });
  study.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hide();
    if (!e.target.matches("[role=tab]")) return;
    if (e.key === "Delete") return close(active);
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    open(tabs[(tabs.indexOf(active) + (e.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length]);
    $(".current [role=tab]").focus({ preventScroll: true });
  });
  const hash = () => (Object.hasOwn(sites, location.hash.slice(1)) ? location.hash.slice(1) : "amazon");
  window.addEventListener("hashchange", () => {
    if (Object.hasOwn(sites, location.hash.slice(1))) open(hash());
  });
  open(hash());
})();
