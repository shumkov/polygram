/*
 * What the Meet bot page tells the talk service about its own failures, so a
 * failure in Recall's browser can be read from the service log: an error
 * that stopped the page (name, code, message, stack, the browser's user
 * agent), and an action a content-security policy refused or, report-only,
 * would refuse (the directive and the origin it pointed at).
 *
 * Nothing a token can sit in leaves the page: URLs lose their query and
 * fragment, and a refused URL is reduced to its origin (or its scheme, for
 * blob:, data: and the like).
 *
 * The page loads it as a plain script; it defines window.MeetReport.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MeetReport = api;
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const cut = (value, max) => {
    const s = String(value == null ? '' : value);
    return s.length > max ? `${s.slice(0, max)}…` : s;
  };

  // Each URL in a text without its query and fragment; a stack frame's
  // line and column after it stay.
  const withoutQueries = (text) => String(text == null ? '' : text)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#()'"]*)[?#][^\s()'"]*?(:\d+(?::\d+)?)?(?=[\s()'"]|$)/gi, '$1$2');

  // Where a refused URL pointed: the origin of a network URL, the scheme of
  // any other, or the keyword the browser gives ("inline", "eval", "blob").
  function originOf(uri) {
    const s = String(uri == null ? '' : uri);
    try {
      const u = new URL(s);
      return /^(https?|wss?):$/.test(u.protocol) ? u.origin : u.protocol.slice(0, -1);
    } catch (e) {
      return cut(s.replace(/[^a-z0-9-].*$/is, ''), 40);
    }
  }

  function errorEvent(err, ua) {
    const e = err && typeof err === 'object' ? err : { name: typeof err, message: err };
    return {
      type: 'error',
      name: cut(e.name || 'Error', 60),
      code: typeof e.code === 'number' || typeof e.code === 'string' ? e.code : null,
      message: cut(withoutQueries(e.message), 400),
      stack: cut(withoutQueries(e.stack), 2000),
      ua: cut(ua, 200),
    };
  }

  // A securitypolicyviolation event.
  function violationEvent(e) {
    return {
      type: 'csp',
      directive: cut(e.effectiveDirective || e.violatedDirective, 40),
      blocked: originOf(e.blockedURI),
      source: cut(withoutQueries(e.sourceFile), 200),
      line: Number(e.lineNumber) || 0,
      enforced: e.disposition !== 'report',
    };
  }

  return { errorEvent, violationEvent };
}));
