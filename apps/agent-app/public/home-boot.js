// Runs in the head, before the page paints. The app used to live at the site's root, so links to it
// carried ?network=…; the app is at /app now, and this sends such a link on with its whole query.
(function forwardOldAppLinks() {
  if (new URLSearchParams(location.search).has('network')) location.replace(`app${location.search}${location.hash}`);
}());
