(() => {
  for (const command of document.querySelectorAll(".command")) {
    const button = document.createElement("button");
    const code = command.querySelector("code");
    button.dataset.copy = code.id;
    button.setAttribute("aria-label", code.textContent.startsWith("curl") ? "Copy install command" :
      code.id === "chrome-extensions-url" ? "Copy address" : "Copy path");
    button.setAttribute("aria-describedby", code.id);
    command.append(button);
  }

  for (const button of document.querySelectorAll("[data-copy]")) {
    const text = document.getElementById(button.dataset.copy);
    const label = button.getAttribute("aria-label");
    const hint = button.id === "agent-start" && document.getElementById("agent-hint");
    const message = hint && hint.querySelector("span");
    const original = message && message.textContent;
    button.insertAdjacentHTML("beforeend", `<svg aria-hidden="true" viewBox="0 0 24 24">
      <g><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M15 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2"/></g>
      <path d="m5 12 4 4L19 6"/></svg>`);
    button.setAttribute("aria-live", "polite");
    button.title = label;
    let timer;
    button.addEventListener("click", async () => {
      if (button.hasAttribute("aria-busy")) return;
      clearTimeout(timer);
      button.setAttribute("aria-busy", "true");
      let status;
      try {
        await navigator.clipboard.writeText(text.textContent);
        status = "Copied";
        button.classList.add("copied");
        if (hint) {
          text.hidden = true;
          message.textContent = hint.dataset.copied;
        }
      } catch {
        button.classList.remove("copied");
        const details = text.closest("details");
        if (details) details.open = true;
        text.hidden = false;
        window.getSelection()?.selectAllChildren(text);
        status = "Text selected. Copy it manually.";
        if (hint) message.textContent = status;
      }
      button.removeAttribute("aria-busy");
      button.title = status;
      button.setAttribute("aria-label", status);
      timer = setTimeout(() => {
        button.classList.remove("copied");
        button.title = label;
        button.setAttribute("aria-label", label);
        if (hint) message.textContent = original;
      }, 2500);
    });
  }
})();
