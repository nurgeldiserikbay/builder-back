import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ArtifactValidationError } from './artifacts.js';
import { ALL_MASTERS, hoursText, localClock, localDay, normalizeSchedule, openDays, scheduleIssues, slotsFor, templateSchedule, zonedTime, type Schedule } from './schedule.js';

const day = { from: '10:00', to: '13:00' };
const schedule: Schedule = normalizeSchedule({
  timezone: 'Asia/Almaty',
  services: [{ name: 'Маникюр', minutes: 90 }, { name: 'Педикюр', minutes: 60 }],
  masters: [
    { key: 'm1', name: 'Айгерим', services: [], week: [day, day, day, day, day, null, null] },
    { key: 'm2', name: 'Дана', services: ['Педикюр'], week: [null, day, null, null, null, null, null] },
  ],
  rules: { slotStep: 30, minNoticeHours: 2, horizonDays: 7, cancelHours: 3 },
});
// Tuesday 10 November 2026, 07:00 in Almaty (02:00 UTC).
const now = new Date('2026-11-10T02:00:00Z');

describe('Booking schedule', () => {
  it('converts wall-clock time in the zone', () => {
    assert.equal(zonedTime('2026-11-10', 10 * 60, 'Asia/Almaty').toISOString(), '2026-11-10T05:00:00.000Z');
    assert.equal(zonedTime('2026-11-10', 10 * 60, 'Europe/Moscow').toISOString(), '2026-11-10T07:00:00.000Z');
    assert.equal(localDay(new Date('2026-11-10T20:30:00Z'), 'Asia/Almaty'), '2026-11-11');
    assert.equal(localClock(new Date('2026-11-10T05:30:00Z'), 'Asia/Almaty'), '10:30');
  });

  it('offers start times within working hours, with room for the whole service', () => {
    const slots = slotsFor(schedule, 'Маникюр', null, '2026-11-11', [], now);
    assert.deepEqual(slots.map((slot) => localClock(slot.startsAt, 'Asia/Almaty')), ['10:00', '10:30', '11:00', '11:30']);
    assert.deepEqual(slots[0]!.masterKeys, ['m1']);
  });

  it('respects the minimum notice, the horizon and days off', () => {
    // 07:00 now + 2 h notice → the first start today is 10:00 (already past 09:00).
    const lateNow = new Date('2026-11-10T05:10:00Z'); // 10:10 local
    assert.deepEqual(slotsFor(schedule, 'Педикюр', null, '2026-11-10', [], lateNow).map((slot) => localClock(slot.startsAt, 'Asia/Almaty')), []);
    assert.equal(slotsFor(schedule, 'Маникюр', null, '2026-11-14', [], now).length, 0); // Saturday off
    assert.equal(slotsFor(schedule, 'Маникюр', null, '2026-11-20', [], now).length, 0); // beyond 7 days
    assert.equal(slotsFor(schedule, 'Маникюр', null, '2026-11-09', [], now).length, 0); // the past
  });

  it('removes times that overlap an existing booking of that master; «any master» uses who is free', () => {
    const busy = [{ masterKey: 'm1', startsAt: zonedTime('2026-11-10', 11 * 60, 'Asia/Almaty'), endsAt: zonedTime('2026-11-10', 12 * 60, 'Asia/Almaty') }];
    const any = slotsFor(schedule, 'Педикюр', null, '2026-11-10', busy, now);
    assert.deepEqual(any.map((slot) => `${localClock(slot.startsAt, 'Asia/Almaty')}:${slot.masterKeys.join('+')}`), ['10:00:m1+m2', '10:30:m2', '11:00:m2', '11:30:m2', '12:00:m1+m2']);
    const onlyFirst = slotsFor(schedule, 'Педикюр', 'm1', '2026-11-10', busy, now);
    assert.deepEqual(onlyFirst.map((slot) => localClock(slot.startsAt, 'Asia/Almaty')), ['10:00', '12:00']);
  });

  it('lists only days with free time', () => {
    assert.deepEqual(openDays(schedule, 'Маникюр', null, [], now).map((item) => item.day), ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-16']);
  });

  it('validates input and explains what blocks booking', () => {
    assert.throws(() => normalizeSchedule({ ...schedule, timezone: 'Mars/Base' }), ArtifactValidationError);
    assert.throws(() => normalizeSchedule({ ...schedule, services: [{ name: 'A', minutes: 7 }] }), ArtifactValidationError);
    assert.throws(() => normalizeSchedule({ ...schedule, masters: [{ ...schedule.masters[0], week: [{ from: '12:00', to: '10:00' }, null, null, null, null, null, null] }] }), ArtifactValidationError);
    const unknown = normalizeSchedule({ ...schedule, masters: [{ ...schedule.masters[1], services: ['Педикюр', 'Стрижка'] }] });
    assert.deepEqual(unknown.masters[0]!.services, ['Педикюр']);
    assert.match(scheduleIssues(unknown).map((issue) => issue.message).join(' '), /«Маникюр» не делает ни один мастер/);
    assert.deepEqual(scheduleIssues(schedule), []);
    const template = templateSchedule({ services: [{ name: 'Стрижка', description: null, price: '5000' }], hours: null });
    assert.equal(template.services[0]!.minutes, 60);
    assert.deepEqual(scheduleIssues(template), []);
  });
  it('keeps the break free: no visit starts in it or runs into it', () => {
    const lunch = { from: '10:00', to: '16:00', breakFrom: '13:00', breakTo: '14:00' };
    const withBreak = normalizeSchedule({ ...schedule, masters: [{ key: 'm1', name: 'Айгерим', services: [], week: [lunch, lunch, lunch, lunch, lunch, null, null] }] });
    const clocks = slotsFor(withBreak, 'Педикюр', null, '2026-11-11', [], now).map((slot) => localClock(slot.startsAt, 'Asia/Almaty'));
    assert.deepEqual(clocks, ['10:00', '10:30', '11:00', '11:30', '12:00', '14:00', '14:30', '15:00']);
    assert.equal(hoursText(lunch), '10:00–16:00, перерыв 13:00–14:00');
    // A schedule from before breaks keeps its days exactly as they were.
    assert.deepEqual(schedule.masters[0]!.week[0], { from: '10:00', to: '13:00' });
    assert.equal('bufferMinutes' in schedule.rules, false);
    // The break must lie inside the day, with both ends.
    for (const bad of [{ ...lunch, breakTo: undefined }, { ...lunch, breakFrom: '09:00' }, { ...lunch, breakFrom: '14:00', breakTo: '13:00' }, { ...lunch, breakTo: '16:00' }]) {
      assert.throws(() => normalizeSchedule({ ...withBreak, masters: [{ ...withBreak.masters[0], week: [bad, null, null, null, null, null, null] }] }), ArtifactValidationError);
    }
    // The longest service must fit before or after the break, not across it.
    const tight = normalizeSchedule({ ...schedule, services: [{ name: 'Маникюр', minutes: 150 }], masters: [{ key: 'm1', name: 'Айгерим', services: [], week: [{ from: '10:00', to: '14:00', breakFrom: '12:00', breakTo: '12:30' }, null, null, null, null, null, null] }] });
    assert.match(scheduleIssues(tight).map((issue) => issue.message).join(' '), /короче самой длинной услуги/);
  });

  it('keeps a pause after every visit, and treats closed time as busy for every master', () => {
    const paused = normalizeSchedule({ ...schedule, rules: { ...schedule.rules, bufferMinutes: 15 } });
    assert.equal(paused.rules.bufferMinutes, 15);
    assert.throws(() => normalizeSchedule({ ...schedule, rules: { ...schedule.rules, bufferMinutes: 7 } }), ArtifactValidationError);
    const visit = [{ masterKey: 'm1', startsAt: zonedTime('2026-11-11', 11 * 60, 'Asia/Almaty'), endsAt: zonedTime('2026-11-11', 12 * 60, 'Asia/Almaty') }];
    // 60-minute visits around 11:00–12:00 with a 15-minute pause: 10:00 would end at 11:00 + pause; 12:00 starts inside the pause.
    const clocks = slotsFor(paused, 'Педикюр', 'm1', '2026-11-11', visit, now).map((slot) => localClock(slot.startsAt, 'Asia/Almaty'));
    assert.deepEqual(clocks, []);
    const longer = normalizeSchedule({ ...paused, masters: [{ ...paused.masters[0], week: [null, null, { from: '09:00', to: '14:00' }, null, null, null, null] }] });
    assert.deepEqual(slotsFor(longer, 'Педикюр', 'm1', '2026-11-11', visit, now).map((slot) => localClock(slot.startsAt, 'Asia/Almaty')), ['09:00', '09:30', '12:30', '13:00']);
    // The whole place closed for the day: no master has time.
    const closed = [{ masterKey: ALL_MASTERS, startsAt: zonedTime('2026-11-10', 0, 'Asia/Almaty'), endsAt: zonedTime('2026-11-11', 0, 'Asia/Almaty') }];
    assert.equal(slotsFor(schedule, 'Педикюр', null, '2026-11-10', closed, now).length, 0);
    assert.ok(slotsFor(schedule, 'Педикюр', null, '2026-11-11', closed, now).length > 0);
  });

  it('lets the owner book without the notice clients must give, never in the past', () => {
    const lateNow = new Date('2026-11-10T05:10:00Z'); // 10:10 local, 2 h notice
    assert.deepEqual(slotsFor(schedule, 'Педикюр', null, '2026-11-10', [], lateNow, { ignoreNotice: true }).map((slot) => localClock(slot.startsAt, 'Asia/Almaty')), ['10:30', '11:00', '11:30', '12:00']);
  });
});
