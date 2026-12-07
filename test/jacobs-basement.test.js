// Tests for the Jacobs Basement parser.
//
// fixtures/jacobs-skiddle-cards.json holds every card from Jacobs' Skiddle
// listing widget (promoter 169976) on 7 Dec 2026, each captured while hovered
// so the overlay with age, times and blurb is included. The widget mixes
// Jacobs Roof Garden, Antiques Market and Basement events; only Basement
// ones are kept, and the cancelled 11 Dec show is dropped.
//
// Run with: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseJacobsBasementCards } = require('../scrape.js');

const cards = require('./fixtures/jacobs-skiddle-cards.json');
const NOW = new Date(2026, 11, 7);

test('keeps only live Jacobs Basement events, with the hover details', () => {
  assert.equal(cards.length, 12);
  assert.deepEqual(parseJacobsBasementCards(cards, { now: NOW }), [{
    title: 'Basement Jazz with the Jack Mac Quartet',
    date: 'Friday, 26 February 2027',
    url: 'https://www.skiddle.com/whats-on/Cardiff/Jacobs-Basement/Basement-Jazz-with-the-Jack-Mac-Quartet/43260075/',
    imageUrl: 'https://skiddle.imgix.net/5/4/3/2486398_78524f48_basement-jazz-with-the-jack-mac-quartet_1024.jpg',
    venue: 'Jacobs Basement',
    eventStartDate: '2027-02-26 17:30:00',
    eventEndDate: '2027-02-26 23:00:00',
    shortDescription: 'Basement Jazz is back. This winter, head underground for sexy jazz in the basement',
    details: 'Minimum age: 18 · 5:30 pm – 11:00 pm',
  }]);
});

test('the fixture does include roof garden, market and cancelled cards', () => {
  const text = cards.join(' ');
  assert.match(text, /Jacobs Roof Garden, Cardiff/);
  assert.match(text, /Jacobs Antiques Market, Cardiff/);
  assert.ok(cards.some((c) => /Jacobs Basement/.test(c) && />cancelled</i.test(c)));
});

test('runs past midnight into the next day', () => {
  const late = cards.find((c) => /43260075/.test(c)).replace(/5:30 pm til 11:00 pm/, '9:00 pm til 2:00 am');
  const [ev] = parseJacobsBasementCards([late], { now: NOW });
  assert.equal(ev.eventStartDate, '2027-02-26 21:00:00');
  assert.equal(ev.eventEndDate, '2027-02-27 02:00:00');
});
