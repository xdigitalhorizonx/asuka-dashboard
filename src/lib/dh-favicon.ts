/**
 * Digital Horizon's mark as a data: URI, for the tab icon of the pages clients see (live
 * invoices and quotes). Inline because those pages are opened on digitalhorizon.dev, which
 * forwards only the page itself and the board's mount here: an icon file at a path of its
 * own would be asked of the site, not of this app.
 */
export const DH_FAVICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="11" fill="#FFFFFF"/><line x1="9" y1="15" x2="39" y2="15" stroke="#F28CB4" stroke-width="6.5" stroke-linecap="round"/><line x1="15.5" y1="24" x2="32.5" y2="24" stroke="#5EA9EA" stroke-width="6.5" stroke-linecap="round"/><line x1="20" y1="33" x2="28" y2="33" stroke="#7ECF97" stroke-width="6.5" stroke-linecap="round"/></svg>'
  );
