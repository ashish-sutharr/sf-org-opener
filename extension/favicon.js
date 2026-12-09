// SF Org Opener - content script.
// Recolors the tab icon of Salesforce pages by org type, with the same colors
// as the popup: Production red, Sandbox orange, Dev Ed purple, Scratch green.
// It only changes the <link rel="icon"> in the page head; it reads nothing else.

(() => {
  const COLORS = {
    prod: '#d92d20',
    sandbox: '#f79009',
    dev: '#7f56d9',
    scratch: '#2e844a',
  };

  // The org type is part of the My Domain host name:
  //   acme.my.salesforce.com / acme.lightning.force.com                  -> production
  //   acme--uat.sandbox.my.salesforce.com / ...sandbox.lightning.force.com -> sandbox
  //   acme-dev-ed.develop.my.salesforce.com / ...develop.lightning.force.com -> Developer Edition
  //   x.scratch.my.salesforce.com / ...scratch.lightning.force.com      -> scratch
  function orgType(host) {
    const labels = host.toLowerCase().split('.');
    if (labels.includes('sandbox')) return 'sandbox';
    if (labels.includes('develop')) return 'dev';
    if (labels.includes('scratch')) return 'scratch';
    return 'prod';
  }

  const type = orgType(location.hostname);
  const color = COLORS[type];
  // Visible in DevTools (<html data-sf-org-opener="prod">): shows the script ran.
  document.documentElement.dataset.sfOrgOpener = type;
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    `<path fill="${color}" d="M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A6 6 0 0 0 6 20h13a5 5 0 0 0 .35-9.96z"/>` +
    '</svg>';
  const href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  const MARK = 'sfOrgOpener';

  function apply() {
    const head = document.head;
    if (!head) return;
    // Remove Salesforce's own icons; Chrome would otherwise pick one of them.
    for (const link of head.querySelectorAll('link[rel~="icon"]')) {
      if (!link.dataset[MARK]) link.remove();
    }
    let ours = head.querySelector(`link[data-sf-org-opener]`);
    if (!ours) {
      ours = document.createElement('link');
      ours.rel = 'icon';
      ours.type = 'image/svg+xml';
      ours.dataset[MARK] = '1';
      head.appendChild(ours);
    }
    if (ours.href !== href) ours.href = href;
  }

  apply();
  // Lightning can add an icon or rewrite the href of an existing one while it
  // loads or navigates; put ours back. Only <head> is watched, so the busy page
  // body costs nothing. A budget stops a tug of war with another extension that
  // also sets the icon.
  let budget = 50;
  setInterval(() => (budget = 50), 60 * 1000);
  if (document.head) {
    new MutationObserver((mutations) => {
      const touched = mutations.some((m) =>
        m.type === 'attributes'
          ? m.target.nodeName === 'LINK'
          : [...m.addedNodes, ...m.removedNodes].some((n) => n.nodeName === 'LINK')
      );
      if (touched && budget-- > 0) apply();
    }).observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'rel'] });
  }
})();
