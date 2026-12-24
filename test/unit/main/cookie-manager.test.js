// Unit tests for src/main/cookie-manager.js. Designer live preview asks the cookie
// manager for the Cookie header of the Studio workspace URL and installs it as a
// declarativeNetRequest rule for the Connect host.
import {
  describe, expect, it,
} from 'vitest';

import CookieManager from '../../../src/main/cookie-manager';
import DeclarativeNetComponents from '../../../src/main/declarative-net-engine';
import { createWorker } from '../support/helpers';

const { CookieHeaderRule } = DeclarativeNetComponents;

const WORKSPACE_PATH = '/nuxeo/site/studio/v2/project/my-project/workspace/ws.resources';
const WORKSPACE_URL = new URL(`https://connect.nuxeo.com${WORKSPACE_PATH}`);
const LOCAL_WORKSPACE_URL = new URL(`http://localhost:8080${WORKSPACE_PATH}`);
const SESSION_ID = '0123456789ABCDEF0123456789ABCDEF';

// A cookie as chrome.cookies.getAll reports it.
const chromeCookie = (properties) => ({
  domain: 'connect.nuxeo.com',
  hostOnly: true,
  httpOnly: false,
  path: '/',
  sameSite: 'unspecified',
  secure: false,
  session: true,
  storeId: '0',
  ...properties,
});
// The Connect session cookie. Connect is served over https and sets it Secure
// and HttpOnly.
const SESSION_COOKIE = chromeCookie({
  name: 'JSESSIONID', value: SESSION_ID, path: '/nuxeo', httpOnly: true, secure: true, sameSite: 'no_restriction',
});
// A preference that a script sets, without the Secure attribute.
const THEME_COOKIE = chromeCookie({ name: 'studio.theme', value: 'dark', sameSite: 'lax' });
// HttpOnly, without the Secure attribute.
const HTTP_ONLY_COOKIE = chromeCookie({
  name: 'nxsession', value: 'a1b2c3', httpOnly: true, sameSite: 'strict',
});
// A load balancer stickiness cookie: Secure, readable by scripts, with a base64 value
// ('+', '/' and '=' are valid cookie-octets, RFC 6265 section 4.1.1).
const BALANCER_VALUE = 'kq3NE5ZsTt+9jY/xV2pLwA==';
const BALANCER_COOKIE = chromeCookie({
  name: 'AWSALBCORS', value: BALANCER_VALUE, secure: true, sameSite: 'no_restriction',
});
// No SameSite attribute: Chrome reports sameSite 'unspecified'. Not Secure.
const LOCALE_COOKIE = chromeCookie({ name: 'studio.locale', value: 'en' });
const onLocalhost = (cookie) => ({ ...cookie, domain: 'localhost' });
// The session cookie of a server on http://localhost:8080: HttpOnly, not Secure.
const LOCAL_SESSION_COOKIE = onLocalhost(chromeCookie({
  name: 'JSESSIONID', value: 'server-session-id', path: '/nuxeo', httpOnly: true,
}));

// Chrome shows the extension a cookie only if it has host permission for
// https://<domain>/ when the cookie is Secure, or http://<domain>/ when it is
// not. At install the extension has https://connect.nuxeo.com/* (and the
// preprod Connect host) only, so it sees the Secure Connect cookies alone.
// Tests that need cookies that are not Secure, or cookies of localhost, first
// grant the optional host permissions of the manifest that they need
// ('http://*/*', 'https://*/*'), as Chrome does once the user has granted them.
const grantOptionalHostPermissions = (...origins) => chrome.__fake.permissions.grant({ origins });

const cookieHeaderOf = (url) => createWorker().cookieManager.cookieHeaderOf(url);

// The attributes that cookieHeaderOf() writes after each name=value pair today
// (see the test documenting the current format). They are not cookies.
const ATTRIBUTE = /^(Secure|HttpOnly|SameSite=.*)$/;

// The cookies of a Cookie header, as [name, value] pairs in header order. Most
// tests assert these, so that only one test depends on the attribute suffixes.
const cookiesIn = (header) => header
  .split('; ')
  .filter((part) => part !== '' && !ATTRIBUTE.test(part))
  .map((pair) => {
    const separator = pair.indexOf('=');
    return separator < 0 ? [pair] : [pair.slice(0, separator), pair.slice(separator + 1)];
  });

describe('CookieManager', () => {
  it('is the cookieManager component of the service worker', () => {
    // instanceof inside toBe(true): a failing matcher would format the whole worker graph.
    expect(createWorker().cookieManager instanceof CookieManager).toBe(true);
  });

  describe('cookieHeaderOf()', () => {
    // The one test of the getAll request. With { domain }, Chrome returns the
    // cookies of the host and of its subdomains, whatever their path; the other
    // tests check the header that results.
    it('documents the current chrome.cookies.getAll request ({ domain: <URL hostname> })', async () => {
      chrome.__fake.cookies.set([SESSION_COOKIE]);
      await cookieHeaderOf(WORKSPACE_URL);
      expect(chrome.__fake.calls('cookies.getAll')).toEqual([
        { path: 'cookies.getAll', args: [{ domain: 'connect.nuxeo.com' }] },
      ]);
    });

    it('leaves the port out of the domain, so it finds the cookies of a host served on another port', async () => {
      grantOptionalHostPermissions('http://*/*'); // a localhost cookie that is not Secure
      chrome.__fake.cookies.set([LOCAL_SESSION_COOKIE]);
      const { domain, cookieHeader } = await cookieHeaderOf(LOCAL_WORKSPACE_URL);
      expect(domain).toBe('localhost');
      expect(cookiesIn(cookieHeader)).toEqual([['JSESSIONID', 'server-session-id']]);
    });

    it('resolves the domain with an empty header when the domain has no cookies', async () => {
      await expect(cookieHeaderOf(WORKSPACE_URL)).resolves.toEqual({ domain: 'connect.nuxeo.com', cookieHeader: '' });
    });

    it('resolves the domain with an empty header when chrome.cookies.getAll resolves no list', async () => {
      // MV3 Chrome always resolves a list; this covers the module's defensive branch.
      chrome.cookies.getAll = () => Promise.resolve(undefined);
      await expect(cookieHeaderOf(WORKSPACE_URL)).resolves.toEqual({ domain: 'connect.nuxeo.com', cookieHeader: '' });
    });

    it('joins the cookies with "; " in the order Chrome returns them and keeps their values verbatim', async () => {
      grantOptionalHostPermissions('http://*/*'); // the theme cookie is not Secure
      // Deliberately not in name order.
      chrome.__fake.cookies.set([THEME_COOKIE, SESSION_COOKIE, BALANCER_COOKIE]);
      const { domain, cookieHeader } = await cookieHeaderOf(WORKSPACE_URL);
      expect(domain).toBe('connect.nuxeo.com');
      expect(cookiesIn(cookieHeader)).toEqual([
        ['studio.theme', 'dark'],
        ['JSESSIONID', SESSION_ID],
        ['AWSALBCORS', BALANCER_VALUE],
      ]);
    });

    // The one test of the attribute suffixes. The MV3 migration (049e20c) added
    // them; before it the header held plain name=value pairs. Secure, HttpOnly
    // and SameSite are Set-Cookie attributes, not RFC 6265 (section 5.4)
    // cookie-pair syntax, so a change to plain pairs is expected to edit this
    // test only.
    it('documents the current format: "; Secure", "; HttpOnly" and "; SameSite=<value>" follow each pair, as Chrome reports the cookie', async () => {
      grantOptionalHostPermissions('http://*/*'); // nxsession, studio.theme and studio.locale are not Secure
      chrome.__fake.cookies.set([SESSION_COOKIE, BALANCER_COOKIE, HTTP_ONLY_COOKIE, THEME_COOKIE, LOCALE_COOKIE]);
      await expect(cookieHeaderOf(WORKSPACE_URL)).resolves.toEqual({
        domain: 'connect.nuxeo.com',
        cookieHeader: `JSESSIONID=${SESSION_ID}; Secure; HttpOnly; SameSite=no_restriction; `
          + `AWSALBCORS=${BALANCER_VALUE}; Secure; SameSite=no_restriction; `
          + 'nxsession=a1b2c3; HttpOnly; SameSite=strict; '
          + 'studio.theme=dark; SameSite=lax; '
          + 'studio.locale=en; SameSite=unspecified',
      });
    });

    it('leaves secure cookies out of the header of an http URL', async () => {
      // Chrome shows the Secure localhost cookies with https://*/* (it checks
      // https://localhost/ for them) and the theme cookie with http://*/*, so
      // the cookie manager itself has to leave the Secure ones out.
      grantOptionalHostPermissions('http://*/*', 'https://*/*');
      chrome.__fake.cookies.set([onLocalhost(SESSION_COOKIE), onLocalhost(BALANCER_COOKIE), onLocalhost(THEME_COOKIE)]);
      const { domain, cookieHeader } = await cookieHeaderOf(LOCAL_WORKSPACE_URL);
      expect(domain).toBe('localhost');
      expect(cookiesIn(cookieHeader)).toEqual([['studio.theme', 'dark']]);
    });

    it.each(['http', 'https'])('keeps httpOnly cookies in the header of an %s URL', async (scheme) => {
      grantOptionalHostPermissions('http://*/*'); // nxsession is not Secure
      chrome.__fake.cookies.set([HTTP_ONLY_COOKIE]);
      const { domain, cookieHeader } = await cookieHeaderOf(new URL(`${scheme}://connect.nuxeo.com${WORKSPACE_PATH}`));
      expect(domain).toBe('connect.nuxeo.com');
      expect(cookiesIn(cookieHeader)).toEqual([['nxsession', 'a1b2c3']]);
    });

    // No caller passes such a URL (live preview passes the Connect URL), so this only documents the filter.
    it('documents the current header of a URL that is neither http nor https: no secure or httpOnly cookies', async () => {
      grantOptionalHostPermissions('http://*/*'); // nxsession and studio.theme are not Secure
      chrome.__fake.cookies.set([SESSION_COOKIE, BALANCER_COOKIE, HTTP_ONLY_COOKIE, THEME_COOKIE]);
      const { domain, cookieHeader } = await cookieHeaderOf(new URL('ftp://connect.nuxeo.com/pub/'));
      expect(domain).toBe('connect.nuxeo.com');
      expect(cookiesIn(cookieHeader)).toEqual([['studio.theme', 'dark']]);
    });

    it('rejects with the Chrome error when the cookies cannot be read', async () => {
      chrome.__fake.failNext('cookies.getAll', 'Failed to read cookies.');
      await expect(cookieHeaderOf(WORKSPACE_URL)).rejects.toThrow('Failed to read cookies.');
    });

    it('provides the value of the Cookie rule that live preview installs for the Connect host', async () => {
      // Only the host permissions granted at install, as live preview runs by
      // default: Chrome shows the Secure Connect cookies.
      chrome.__fake.cookies.set([SESSION_COOKIE, BALANCER_COOKIE]);
      const worker = createWorker();
      // As DesignerLivePreview.pushCookieHeaderOf() and enable() do.
      const { domain, cookieHeader } = await worker.cookieManager.cookieHeaderOf(WORKSPACE_URL);
      await worker.declarativeNetEngine.push(new CookieHeaderRule(domain, cookieHeader));
      await worker.declarativeNetEngine.flush();
      expect(cookiesIn(cookieHeader)).toEqual([['JSESSIONID', SESSION_ID], ['AWSALBCORS', BALANCER_VALUE]]);
      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([{
        id: 848267186,
        priority: 1,
        condition: { urlFilter: '*://connect.nuxeo.com/*' },
        action: {
          type: 'modifyHeaders',
          requestHeaders: [{ header: 'Cookie', operation: 'set', value: cookieHeader }],
        },
      }]);
    });
  });
});
