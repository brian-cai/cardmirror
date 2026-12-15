/**
 * Harness boot: put the app's own page markup in place first (some dialog
 * modules pull in the app entry, which wires up index.html's elements on
 * import), then load the scenarios. The dialogs open over the running app,
 * as they do for a user.
 */
const html = await (await fetch('/index.html')).text();
const page = new DOMParser().parseFromString(html, 'text/html');
for (const s of page.body.querySelectorAll('script')) s.remove();
for (const a of page.documentElement.attributes) document.documentElement.setAttribute(a.name, a.value);
document.body.innerHTML = page.body.innerHTML;
for (const a of page.body.attributes) document.body.setAttribute(a.name, a.value);
// `?titlebar=1`: as in a macOS / Windows window, where the app draws its own
// title strip over the top of the page (title-bar.ts). The system gives the
// strip its height there; here it is Windows' 32px, the tallest.
if (new URLSearchParams(location.search).has('titlebar')) {
  Object.defineProperty(navigator, 'windowControlsOverlay', { value: { visible: true }, configurable: true });
  document.documentElement.style.setProperty('--titlebar-h', '32px');
}
await import('./harness.js');
export {};
