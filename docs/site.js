// A click on a section's link button copies that section's address, and says so for a moment.
for (const a of document.querySelectorAll("a.anchor")) {
  a.addEventListener("click", (e) => {
    if (!navigator.clipboard) return; // the link still works as a link
    e.preventDefault();
    const url = new URL(a.getAttribute("href"), location.href).href;
    history.replaceState(null, "", url);
    navigator.clipboard.writeText(url).then(() => {
      a.classList.add("copied");
      a.title = "Copied";
      setTimeout(() => (a.classList.remove("copied"), (a.title = "Copy link")), 1500);
    }, () => (location.href = url));
  });
}
