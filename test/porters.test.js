// Tests for the Porters parser.
//
// fixtures/porters-cards.json holds every SociableKit event card
// (<article class="sk-event-item">) from porterscardiff.org/events-1 on
// 7 Dec 2026, after clicking "Load more events".
//
// Run with: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePortersCards } = require('../scrape.js');

const cards = require('./fixtures/porters-cards.json');
const NOW = new Date(2026, 11, 7);

test('parses every card with a local start time and Facebook link', () => {
  const events = parsePortersCards(cards, { now: NOW });
  assert.equal(events.length, 23);
  for (const ev of events) {
    assert.match(ev.eventStartDate, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/);
    assert.match(ev.url, /^https:\/\/www\.facebook\.com\/events\/\d+\/$/);
    assert.equal(ev.venue, 'Porters Cardiff');
    assert.ok(ev.title.length > 2);
  }
  const beacons = events.find((e) => /BEACONS/.test(e.title));
  assert.equal(beacons.eventStartDate, '2026-12-10 20:00:00');
  assert.equal(beacons.date, 'Thursday, 10 December 2026');
  assert.equal(beacons.url, 'https://www.facebook.com/events/2406880323388880/');
  assert.match(beacons.description, /^BEACONS MEMBERSHIP END OF YEAR PARTY!\n\nCome join us/);
  assert.match(beacons.description, /Porters, Cardiff\n10\/12\/2026/);
  assert.match(beacons.imageUrl, /^https:\/\/data-image\.sociablekit\.com\//);
});

test('drops events before today', () => {
  const events = parsePortersCards(cards, { now: new Date(2026, 11, 15) });
  assert.ok(events.length < 23);
  assert.ok(events.every((e) => e.eventStartDate >= '2026-12-15'));
});
