// Regression tests for the Fuel Rock Club events-page parser.
//
// fixtures/fuel-events.html is a cut-down copy of
// https://www.fuelrockclub.co.uk/events/: upcoming events as Elementor
// blocks, then a grid of <article class="category-past-events">. The scraper
// used to match that past-events grid and so only ever returned events that
// had already happened.
//
// Run with: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseFuelEvents, parseFuelEventPage } = require('../scrape.js');

const html = fs.readFileSync(path.join(__dirname, 'fixtures/fuel-events.html'), 'utf8');
const BASE = 'https://www.fuelrockclub.co.uk';

test('parses the upcoming events and skips past events, nav and footer', () => {
  const events = parseFuelEvents(html, { today: new Date(2026, 11, 7) });
  assert.deepEqual(events, [
    {
      title: 'LIMESCALE', date: '08/12/2026', eventStartDate: '2026-12-08',
      url: `${BASE}/limescale/`,
      imageUrl: `${BASE}/wp-content/uploads/2026/11/limescale.jpg`,
      venue: 'Fuel Rock Club',
    },
    {
      title: 'PHIL CAMPBELL’S BASTARD SONS CHRISTMAS PARTY @ FUEL – SECOND DATE ADDED!',
      date: '11/12/2026', eventStartDate: '2026-12-11',
      url: `${BASE}/phil-cambells-bastard-sons-christmas-party-fuel-second-date-added/`,
      imageUrl: `${BASE}/wp-content/uploads/2026/10/pcbs2.jpg`,
      venue: 'Fuel Rock Club',
    },
    {
      title: 'PHIL CAMPBELL’S BASTARD SONS CHRISTMAS PARTY!',
      date: '12/12/2026', eventStartDate: '2026-12-12',
      url: `${BASE}/phil-campbells-bastard-sons-christmas-party/`,
      imageUrl: `${BASE}/wp-content/uploads/2026/09/pcbs.jpg`,
      venue: 'Fuel Rock Club',
    },
    {
      title: 'RACHEL STAMP (ACOUSTIC)', date: '13/12/2026', eventStartDate: '2026-12-13',
      url: `${BASE}/rachel-stamp/`,
      imageUrl: `${BASE}/wp-content/uploads/2026/10/rachel-stamp.jpg`,
      venue: 'Fuel Rock Club',
    },
  ]);
});

test('drops listed events dated before today', () => {
  const titles = parseFuelEvents(html, { today: new Date(2026, 11, 12) }).map((e) => e.title);
  assert.deepEqual(titles, ['PHIL CAMPBELL’S BASTARD SONS CHRISTMAS PARTY!', 'RACHEL STAMP (ACOUSTIC)']);
});

test('returns nothing for a page with only past events', () => {
  const pastOnly = html.replace(/<section class="elementor-section elementor-top-section">\s*<div class="elementor-container">\s*<div class="e-con[\s\S]*?<\/section>/, '');
  assert.deepEqual(parseFuelEvents(pastOnly, { today: new Date(2026, 11, 7) }), []);
});

test('handles events laid out as flat sibling widgets', () => {
  const flat = `<div class="elementor-container">
    <div class="w"><p>20/12/2026</p></div>
    <div class="w"><h2><a href="/the-darkness/">THE DARKNESS</a></h2></div>
    <div class="w"><a href="/the-darkness/">EVENT DETAILS &amp; TICKETS</a></div>
    <div class="w"><p>21/12/2026</p></div>
    <div class="w"><h2><a href="/dissonance/">DISSONANCE</a></h2></div>
    <div class="w"><a href="/dissonance/">EVENT DETAILS &amp; TICKETS</a></div>
  </div>`;
  const events = parseFuelEvents(flat, { today: new Date(2026, 11, 7) });
  assert.deepEqual(events.map((e) => [e.date, e.title, e.url]), [
    ['20/12/2026', 'THE DARKNESS', `${BASE}/the-darkness/`],
    ['21/12/2026', 'DISSONANCE', `${BASE}/dissonance/`],
  ]);
});

test('finds the date in minified markup with no whitespace between blocks', () => {
  const minified = html.replace(/>\s+</g, '><');
  assert.equal(parseFuelEvents(minified, { today: new Date(2026, 11, 7) }).length, 4);
});

test('does not take a page heading just before the first event as its title', () => {
  const page = `<div class="elementor-container">
    <div class="w"><h2>EVENTS</h2><p>We host a wide range of events every week.</p></div>
    <div class="w"><p>20/12/2026</p></div>
    <div class="w"><h2><a href="/the-darkness/">THE DARKNESS</a></h2></div>
  </div>`;
  const [ev] = parseFuelEvents(page, { today: new Date(2026, 11, 7) });
  assert.equal(ev.title, 'THE DARKNESS');
  assert.equal(ev.date, '20/12/2026');
});

// fixtures/fuel-events-page.json: the real rendered events page (scripts and
// styles stripped), captured 7 Dec 2026.
test('parses the real events page captured on 7 Dec 2026', () => {
  const { html } = require('./fixtures/fuel-events-page.json');
  const events = parseFuelEvents(html, { today: new Date(2026, 11, 7) });
  assert.equal(events.length, 12);
  assert.deepEqual(events[0], {
    title: 'Limescale', date: '08/12/2026', eventStartDate: '2026-12-08',
    url: `${BASE}/limescale/`, imageUrl: events[0].imageUrl, venue: 'Fuel Rock Club',
  });
  assert.match(events[0].imageUrl, /^https:\/\/www\.fuelrockclub\.co\.uk\/wp-content\//);
  assert.equal(events[11].title, 'Burial, Iselder, Foul Body Autopsy and Their Last Stop');
  // None of the past-events grid (Sunshine & Roses, Slackrr, ...) leaks in.
  assert.ok(events.every((e) => e.eventStartDate >= '2026-12-07'));
  assert.ok(!events.some((e) => /sunshine-roses|slackrr/.test(e.url)));
});

test('reads doors, ages, price and ticket link from an event page', () => {
  const page = `<html><body><header><a href="/events/">EVENTS</a></header><main>
    <h1>Limescale</h1><p>2026-12-08</p><p>Limescale is an up-and-coming alternative band.</p>
    <p><strong>DOORS:</strong>19:30</p><p><strong>AGES:</strong> All ages -18+ from 10pm</p>
    <p><strong>TICKETS</strong> £4.40+booking</p>
    <a href="https://www.universe.com/events/limescale-tickets-B359GX">TICKETS</a>
    <a href="https://www.facebook.com/fuelrockclub">Facebook</a></main></body></html>`;
  assert.deepEqual(parseFuelEventPage(page), {
    doors: '19:30',
    ages: 'All ages -18+ from 10pm',
    ticketPriceFrom: 4.4,
    ticketPriceLabel: '£4.40 + booking fee',
    ticketUrl: 'https://www.universe.com/events/limescale-tickets-B359GX',
  });
  assert.deepEqual(parseFuelEventPage('<body><p>Tickets: Sold Out</p></body>'), { soldOut: true });
  assert.deepEqual(parseFuelEventPage('<body><p>Their first show quickly sold out.</p></body>'), {});
});
