(() => {
  const platform = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent;
  const os = /windows|win32|win64/i.test(platform) ? "Windows" :
    /linux/i.test(platform) && !/android/i.test(navigator.userAgent) ? "Linux" :
    /mac/i.test(platform) && navigator.maxTouchPoints < 2 ? "macOS" : "";
  const builds = [...document.querySelectorAll(".latest a")];
  if (builds.length > 1 && builds.some(link => link.dataset.platform === os)) {
    const platforms = document.querySelector(".platforms");
    platforms.hidden = false;
    for (const link of builds) {
      if (link.dataset.platform !== os) platforms.querySelector("div").append(link.closest(".windows-beta") || link);
    }
  }
  for (const menu of document.querySelectorAll(".choice details")) {
    document.addEventListener("click", event => {
      if (!menu.contains(event.target) && !event.target.closest("#server-copy")) menu.open = false;
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && menu.open) {
        menu.open = false;
        menu.querySelector("summary").focus();
      }
    });
  }
  function visit() {
    if (location.hash === "#releases") document.getElementById("releases").open = true;
    if (!location.hash && /^\/browser\/(index\.html)?$/.test(location.pathname)) {
      document.getElementById("browser").scrollIntoView({ block: "center" });
    }
  }
  visit();
  window.addEventListener("hashchange", visit);

  const dialog = document.getElementById("chrome-setup");
  const steps = dialog.querySelectorAll("section");
  const progress = dialog.querySelectorAll(".setup-progress button");
  const system = dialog.querySelector(".setup-os");
  const count = document.getElementById("setup-count");
  const back = document.getElementById("setup-back");
  const next = document.getElementById("setup-next");
  let current = 0;

  function chooseSystem() {
    for (const part of dialog.querySelectorAll("[data-os]")) {
      part.hidden = !part.dataset.os.split(" ").includes(system.value);
    }
  }

  if (os) system.value = os;
  chooseSystem();
  system.addEventListener("change", chooseSystem);

  function showStep(index) {
    current = index;
    steps.forEach((step, i) => {
      step.hidden = i !== index;
      if (i === index) progress[i].setAttribute("aria-current", "step");
      else progress[i].removeAttribute("aria-current");
    });
    count.textContent = `Step ${index + 1} of ${steps.length}`;
    back.disabled = index === 0;
    next.textContent = index === steps.length - 1 ? "Done" : "Next";
    dialog.scrollTop = 0;
    if (dialog.open) steps[index].querySelector("h3:not([hidden])").focus({ preventScroll: true });
  }

  for (const trigger of document.querySelectorAll("#chrome-download, #setup-guide")) {
    trigger.addEventListener("click", () => {
      trigger.focus({ preventScroll: true });
      showStep(0);
      dialog.showModal();
    });
  }
  progress.forEach((button, i) => button.addEventListener("click", () => showStep(i)));
  back.addEventListener("click", () => showStep(current - 1));
  next.addEventListener("click", () => {
    if (current === steps.length - 1) dialog.close();
    else showStep(current + 1);
  });
  document.getElementById("setup-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) {
      dialog.close();
    }
  });
})();
