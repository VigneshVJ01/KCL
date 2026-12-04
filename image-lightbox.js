(() => {
  if (window.__kclImageLightboxInstalled) return;
  window.__kclImageLightboxInstalled = true;

  const lightbox = document.createElement("div");
  lightbox.id = "player-photo-lightbox";
  lightbox.className = "player-photo-lightbox hidden";
  lightbox.setAttribute("role", "dialog");
  lightbox.setAttribute("aria-modal", "true");
  lightbox.setAttribute("aria-label", "Image preview");
  lightbox.setAttribute("aria-hidden", "true");

  const image = document.createElement("img");
  image.className = "player-photo-lightbox-image";
  image.alt = "Enlarged image";

  const caption = document.createElement("div");
  caption.className = "photo-lightbox-caption";

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "player-photo-lightbox-close";
  closeButton.setAttribute("aria-label", "Close image");
  closeButton.textContent = "×";
  lightbox.append(image, caption, closeButton);
  document.body.appendChild(lightbox);

  let previouslyFocused = null;
  const openImage = thumbnail => {
    const source = thumbnail.currentSrc || thumbnail.getAttribute("src");
    if (!source) return;
    previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    image.src = source;
    image.alt = thumbnail.alt ? `Enlarged image: ${thumbnail.alt}` : "Enlarged image";
    const isTeamLogo = thumbnail.matches(".team-logo-clickable, .team-logo-sm");
    lightbox.classList.toggle("team-logo-lightbox", isTeamLogo);
    lightbox.setAttribute("aria-label", isTeamLogo ? "Team logo preview" : "Image preview");
    caption.textContent = isTeamLogo
      ? thumbnail.dataset.logoCaption || thumbnail.alt.replace(/\s+logo$/i, "")
      : "";
    lightbox.classList.remove("hidden");
    lightbox.setAttribute("aria-hidden", "false");
    closeButton.focus();
  };

  const closeImage = () => {
    if (lightbox.classList.contains("hidden")) return;
    lightbox.classList.add("hidden");
    lightbox.setAttribute("aria-hidden", "true");
    image.removeAttribute("src");
    caption.textContent = "";
    lightbox.classList.remove("team-logo-lightbox");
    lightbox.setAttribute("aria-label", "Image preview");
    if (previouslyFocused && previouslyFocused.isConnected) previouslyFocused.focus();
  };

  document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (!lightbox.classList.contains("hidden")) {
      if (target === lightbox || closeButton.contains(target)) {
        closeImage();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (lightbox.contains(target)) return;
    }

    const thumbnail = target.closest("img");
    if (!thumbnail || thumbnail === image) return;
    openImage(thumbnail);
    event.preventDefault();
    event.stopPropagation();
  }, true);

  document.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      closeImage();
      return;
    }
    if ((event.key === "Enter" || event.key === " ") &&
        event.target instanceof HTMLImageElement &&
        event.target !== image) {
      event.preventDefault();
      openImage(event.target);
    }
  });
})();
