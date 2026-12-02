/**
 * The Meet bot's calendar: Shumabit joins a meeting its Google account is
 * invited to (docs/meet-bot-spec.md, calendar auto-join).
 *
 * Every minute the reader lists the account's own primary calendar
 * (Google Calendar API, scope calendar.events.readonly) for events starting
 * within the next minute or started up to ten minutes ago. An event with a
 * Google Meet link, not cancelled, not all-day and not declined by the
 * account is asked for once (IPC meet_request) with its organizer's email;
 * the daemon decides whose meeting it is (a starter's, or listen-only) and
 * refuses an event it has seen (the event key is its id and start).
 *
 * The credentials file (owner-only) holds an OAuth client of the umi.store
 * organization and a refresh token of the bot's account
 * (scripts/meet-calendar-auth.js makes it). The access token lives in memory
 * and goes only to Google in the Authorization header; requests refuse
 * redirects; response bodies other than the expected JSON are not read.
 */

'use strict';

const { readSmallFile } = require('../llm-config');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const MEET_LINK = /^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:[/?#][^\s]*)?$/;
const EVENT_ID = /^[A-Za-z0-9_-]{1,200}$/;
const DEFAULT_EVERY_MS = 60_000;
const LEAD_MS = 60_000;
const LATE_MS = 10 * 60_000;
const TIMEOUT_MS = 15_000;
const MAX_HANDLED = 512;

function calendarError(code) {
  return Object.assign(new Error(`calendar: ${code}`), { code });
}

/**
 * Whether the organizer is who made the event in Google Calendar: then the
 * organizer is the creating account and the event's iCalUID is Google's. An
 * invitation imported from an email carries whatever organizer the sender
 * wrote, and gets no starter rights (the daemon makes it listen-only).
 */
function organizerVerified(ev) {
  const organizer = typeof ev?.organizer?.email === 'string' ? ev.organizer.email.toLowerCase() : null;
  const creator = typeof ev?.creator?.email === 'string' ? ev.creator.email.toLowerCase() : null;
  return !!organizer && organizer === creator && typeof ev.iCalUID === 'string' && /@google\.com$/.test(ev.iCalUID);
}

/** The event's plain Meet link, or null. */
function meetLinkOf(event) {
  const candidates = [event?.hangoutLink];
  for (const entry of Array.isArray(event?.conferenceData?.entryPoints) ? event.conferenceData.entryPoints : []) {
    if (entry?.entryPointType === 'video') candidates.push(entry.uri);
  }
  for (const value of candidates) {
    const m = typeof value === 'string' ? MEET_LINK.exec(value) : null;
    if (m) return `https://meet.google.com/${m[1]}`;
  }
  return null;
}

function createCalendarReader({
  file, daemon, readFile = (f) => readSmallFile(f, { ownerOnly: true }), fetchImpl = globalThis.fetch,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, everyMs = DEFAULT_EVERY_MS, logger = console,
}) {
  let access = null; // { token, expiresAt }
  let timer = null;
  let running = false;
  let stopped = false;
  const handled = new Set();

  function credentials() {
    let parsed;
    try { parsed = JSON.parse(String(readFile(file))); } catch { throw calendarError('CALENDAR_CREDENTIALS_UNREADABLE'); }
    const { client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken } = parsed || {};
    if (![clientId, clientSecret, refreshToken].every((v) => typeof v === 'string' && v.length >= 4 && v.length <= 512)) {
      throw calendarError('CALENDAR_CREDENTIALS_MALFORMED');
    }
    return { clientId, clientSecret, refreshToken };
  }

  async function accessToken() {
    if (access && now() < access.expiresAt) return access.token;
    const { clientId, clientSecret, refreshToken } = credentials();
    let res;
    try {
      res = await fetchImpl(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch { throw calendarError('CALENDAR_UNREACHABLE'); }
    if (!res.ok) throw calendarError(`CALENDAR_TOKEN_${res.status}`);
    const body = await res.json().catch(() => null);
    if (typeof body?.access_token !== 'string' || !body.access_token) throw calendarError('CALENDAR_BAD_TOKEN');
    const seconds = Number.isFinite(body.expires_in) ? body.expires_in : 3600;
    access = { token: body.access_token, expiresAt: now() + Math.max(60, seconds - 60) * 1000 };
    return access.token;
  }

  async function listDue() {
    const token = await accessToken();
    const t = now();
    const url = new URL(EVENTS_URL);
    url.searchParams.set('timeMin', new Date(t - LATE_MS).toISOString());
    url.searchParams.set('timeMax', new Date(t + LEAD_MS).toISOString());
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('orderBy', 'startTime');
    url.searchParams.set('maxResults', '25');
    let res;
    try {
      res = await fetchImpl(url.toString(), {
        method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch { throw calendarError('CALENDAR_UNREACHABLE'); }
    if (res.status === 401) access = null;
    if (!res.ok) throw calendarError(`CALENDAR_HTTP_${res.status}`);
    const body = await res.json().catch(() => null);
    const items = Array.isArray(body?.items) ? body.items : [];
    return items.filter((ev) => {
      if (ev?.status === 'cancelled' || typeof ev?.id !== 'string' || !EVENT_ID.test(ev.id)) return false;
      const start = Date.parse(ev.start?.dateTime || '');
      if (!Number.isFinite(start) || start - LEAD_MS > t || start + LATE_MS < t) return false;
      const self = Array.isArray(ev.attendees) ? ev.attendees.find((a) => a?.self === true) : null;
      if (self?.responseStatus === 'declined') return false;
      return meetLinkOf(ev) !== null;
    });
  }

  /** One read: every due event not yet handled is asked for. */
  async function tick() {
    if (running) return;
    running = true;
    try {
      for (const ev of await listDue()) {
        const key = `${ev.id}@${new Date(Date.parse(ev.start.dateTime)).toISOString()}`;
        if (handled.has(key)) continue;
        try {
          await daemon.meetRequest({
            eventKey: key, link: meetLinkOf(ev), organizerEmail: typeof ev.organizer?.email === 'string' ? ev.organizer.email : null,
            verified: organizerVerified(ev),
          });
          handled.add(key);
          if (handled.size > MAX_HANDLED) handled.delete(handled.values().next().value);
          logger.log?.('[meet] calendar event asked for');
        } catch (err) {
          logger.log?.(`[meet] calendar event refused code=${err?.code || 'unknown'}`);
          // A refusal the daemon would repeat (not configured, not enabled) is not retried every minute.
          if (typeof err?.code === 'string' && /^(MEET|VOICE_CALL)_/.test(err.code)) handled.add(key);
        }
      }
    } catch (err) {
      logger.error?.(`[meet] calendar read failed code=${err?.code || 'unknown'}`);
    } finally {
      running = false;
    }
  }

  function schedule() {
    if (stopped) return;
    timer = setTimer(async () => { await tick(); schedule(); }, everyMs);
    timer?.unref?.();
  }

  return {
    tick,
    start() { void tick(); schedule(); },
    stop() { stopped = true; clearTimer(timer); },
  };
}

module.exports = { createCalendarReader, meetLinkOf, organizerVerified, TOKEN_URL, EVENTS_URL };
