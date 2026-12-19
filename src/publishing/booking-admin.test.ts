import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { PrismaService } from '../database/prisma.service.js';
import { BillingService } from '../billing/billing.service.js';
import { BookingAdminService } from './booking-admin.service.js';
import { PublishingService } from './publishing.service.js';
import { busyBetween, createBooking } from '../sites/booking-store.js';
import { localClock, localDay, normalizeSchedule, slotsFor, zonedTime } from '../journey/schedule.js';
import { cancelEmail } from '../notifications/booking-reminders.js';

const schedule = normalizeSchedule({
  timezone: 'Asia/Almaty',
  services: [{ name: 'Стрижка', minutes: 60 }],
  masters: [
    { key: 'm1', name: 'Айгерим', services: [], week: Array(7).fill({ from: '09:00', to: '21:00' }) },
    { key: 'm2', name: 'Дана', services: [], week: Array(7).fill({ from: '09:00', to: '21:00' }) },
  ],
  rules: { slotStep: 60, minNoticeHours: 12, horizonDays: 14, cancelHours: 3 },
});
const config = { schedule, prices: { Стрижка: '5 000 ₸' } };

describe('cancel e-mail', () => {
  it('tells the client the time, the reason and where to book again', () => {
    const mail = cancelEmail({ siteName: 'Усы', siteUrl: 'https://usy.example', serviceName: 'Стрижка', startsAt: new Date('2026-12-10T07:00:00Z'), timezone: 'Asia/Almaty', clientName: 'Ерлан <b>', reason: 'мастер заболел', contacts: [{ label: 'Телефон', value: '+7 700 000 00 00' }] });
    assert.match(mail.subject, /Запись отменена: Усы/);
    assert.match(mail.html, /12:00/);
    assert.match(mail.html, /мастер заболел/);
    assert.match(mail.html, /https:\/\/usy\.example\/book/);
    assert.match(mail.html, /Ерлан &lt;b&gt;/);
  });
});

/** Closed time, bookings by phone and cancellations on a live booking site. Against DATABASE_URL; skipped without it. */
describe('booking administration (database)', async () => {
  let prisma: PrismaService | null = null;
  try { prisma = new PrismaService(); await prisma.$queryRaw`SELECT 1 FROM booking_blocks LIMIT 1`; } catch { prisma = null; }
  const skip = prisma ? false : 'database not available';
  const users: string[] = [];
  after(async () => {
    if (!prisma) return;
    await prisma.sitePublication.deleteMany({ where: { project: { ownerUserId: { in: users } } } });
    await prisma.project.deleteMany({ where: { ownerUserId: { in: users } } });
    await prisma.workspace.deleteMany({ where: { ownerUserId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  async function liveSite() {
    const email = `owner-${randomUUID()}@test.local`;
    const owner = await prisma!.user.create({ data: { email, emailNormalized: email, passwordHash: 'x', emailVerifiedAt: new Date(), name: 'Владелец' } });
    users.push(owner.id);
    const workspace = await prisma!.workspace.create({ data: { ownerUserId: owner.id, name: 'W' } });
    const project = await prisma!.project.create({ data: { workspaceId: workspace.id, ownerUserId: owner.id, name: 'Усы', startMode: 'build', status: 'live', projectType: 'booking', routeVersion: '1.0.0' } });
    await prisma!.projectMember.create({ data: { projectId: project.id, userId: owner.id, role: 'owner' } });
    const stage = await prisma!.projectStage.create({ data: { projectId: project.id, stageKey: 'build', definitionVersion: '1', position: 0, status: 'approved' } });
    const version = await prisma!.stageArtifactVersion.create({ data: { projectId: project.id, stageId: stage.id, versionNumber: 1, artifactType: 'site', content: { html: '<!doctype html>', meta: { businessName: 'Усы', booking: config } } as never, origin: 'owner_edit', createdByUserId: owner.id } });
    const publication = await prisma!.sitePublication.create({ data: { projectId: project.id, slug: `b-${randomUUID().slice(0, 8)}`, status: 'live', buildVersionId: version.id, publishedAt: new Date(), publishedByUserId: owner.id } });
    return { owner, project, site: { publicationId: publication.id, projectId: project.id } };
  }

  /** Tomorrow at a local hour, in the site's zone. */
  // Two days ahead: the site asks for 12 hours' notice, so in the evening tomorrow morning is already too soon.
  const aheadAt = (hour: number) => {
    const day = localDay(new Date(Date.now() + 2 * 86_400_000), 'Asia/Almaty');
    return { day, at: zonedTime(day, hour * 60, 'Asia/Almaty') };
  };
  const free = async (site: { publicationId: string; projectId: string }, day: string, master: string | null) => {
    const start = zonedTime(day, 0, 'Asia/Almaty');
    return slotsFor(schedule, 'Стрижка', master, day, await busyBetween(prisma!, site, new Date(start.getTime() - 86_400_000), new Date(start.getTime() + 2 * 86_400_000)), new Date())
      .map((slot) => localClock(slot.startsAt, 'Asia/Almaty'));
  };

  it('closed time disappears from the site at once and comes back when reopened; bookings in it are reported', { skip }, async () => {
    const { owner, project, site } = await liveSite();
    const admin = new BookingAdminService(prisma!);
    const { day, at } = aheadAt(10);
    const booked = await createBooking(prisma!, site, config, { service: 0, master: 'm1', start: at, name: 'Ерлан', phone: '+77000000000', comment: null, email: null }, 'ip');
    assert.ok(booked.ok);
    // Айгерим is off from 09:00 to 13:00: her 10:00 client is returned, Дана keeps her morning.
    const closed = (await admin.addBlock(owner.id, project.id, { masterKey: 'm1', from: zonedTime(day, 9 * 60, 'Asia/Almaty').toISOString(), to: zonedTime(day, 13 * 60, 'Asia/Almaty').toISOString(), note: 'К врачу' })).data;
    assert.deepEqual(closed.conflicts.map((item) => item.clientName), ['Ерлан']);
    assert.equal((await free(site, day, 'm1'))[0], '13:00');
    assert.equal((await free(site, day, 'm2'))[0], '09:00');
    // The whole place closed for the day: nobody can be booked.
    const holiday = (await admin.addBlock(owner.id, project.id, { masterKey: null, from: zonedTime(day, 0, 'Asia/Almaty').toISOString(), to: zonedTime(day, 24 * 60, 'Asia/Almaty').toISOString() })).data.block;
    assert.deepEqual(await free(site, day, null), []);
    const list = (await admin.removeBlock(owner.id, project.id, holiday.id)).data;
    assert.equal(list.blocks.length, 1);
    assert.equal(list.blocks[0]!.masterName, 'Айгерим');
    assert.equal((await free(site, day, null))[0], '09:00');
    await assert.rejects(admin.addBlock(owner.id, project.id, { masterKey: 'm9', from: at.toISOString(), to: new Date(at.getTime() + 3_600_000).toISOString() }), /MASTER_NOT_FOUND/);
    await assert.rejects(admin.addBlock(owner.id, project.id, { masterKey: null, from: at.toISOString(), to: at.toISOString() }), /BLOCK_TIME_INVALID/);
  });

  it('the owner books a phone client sooner than the site allows, never into taken or closed time', { skip }, async () => {
    const { owner, project, site } = await liveSite();
    const admin = new BookingAdminService(prisma!);
    // In 3 hours: inside the 12-hour notice the site asks of clients, but the owner may (when it falls in working hours).
    const soon = new Date(Math.ceil((Date.now() + 3 * 3_600_000) / 3_600_000) * 3_600_000);
    const today = localDay(soon, 'Asia/Almaty');
    const slots = (await admin.slots(owner.id, project.id, { service: 'Стрижка', master: 'm2', day: today })).data.slots;
    const hour = Number(localClock(soon, 'Asia/Almaty').slice(0, 2));
    if (hour >= 9 && hour < 20) assert.ok(slots.some((slot) => new Date(slot.startsAt).getTime() === soon.getTime()));
    const { at } = aheadAt(15);
    const added = await admin.addBooking(owner.id, project.id, { service: 'Стрижка', master: 'm2', start: at.toISOString(), name: 'Гульнара', phone: '+7 701 111 22 33' });
    const row = await prisma!.booking.findUniqueOrThrow({ where: { id: added.data.id } });
    assert.deepEqual([row.source, row.masterKey, row.telegramStatus, row.reminderStatus], ['owner', 'm2', 'skipped', null]);
    await assert.rejects(admin.addBooking(owner.id, project.id, { service: 'Стрижка', master: 'm2', start: at.toISOString(), name: 'Ещё', phone: '+77012223344' }), /BOOKING_SLOT_TAKEN/);
    await assert.rejects(admin.addBooking(owner.id, project.id, { service: 'Маникюр', start: at.toISOString(), name: 'Ещё', phone: '+77012223344' }), /SERVICE_NOT_FOUND/);
    await assert.rejects(admin.addBooking(owner.id, project.id, { service: 'Стрижка', start: at.toISOString(), name: 'Ещё', phone: '12' }), /CLIENT_PHONE_INVALID/);
  });

  it('cancelling tells the owner whom to call when the client left no e-mail, and erases the address', { skip }, async () => {
    delete process.env.RESEND_API_KEY; delete process.env.BREVO_API_KEY;
    const { owner, project, site } = await liveSite();
    const publishing = new PublishingService(prisma!, new BillingService(prisma!));
    const { at } = aheadAt(11);
    const booked = await createBooking(prisma!, site, config, { service: 0, master: 'any', start: at, name: 'Ерлан', phone: '+77000000000', comment: null, email: null }, 'ip');
    assert.ok(booked.ok);
    await prisma!.booking.update({ where: { id: booked.id }, data: { clientEmail: 'erlan@example.com', reminderStatus: 'pending', reminderAt: new Date() } });
    const result = (await publishing.setBookingStatus(owner.id, project.id, booked.id, 'cancelled_by_owner', 'Мастер заболел')).data;
    // Mail is not configured here: the owner is asked to call.
    assert.deepEqual(result.cancelNotice, { emailed: false, clientName: 'Ерлан', clientPhone: '+77000000000' });
    const row = await prisma!.booking.findUniqueOrThrow({ where: { id: booked.id } });
    assert.deepEqual([row.status, row.clientEmail, row.reminderStatus], ['cancelled_by_owner', null, 'skipped']);
    const event = await prisma!.projectEvent.findFirst({ where: { projectId: project.id, type: 'booking_status_changed' }, select: { details: true } });
    assert.equal((event?.details as { reason?: string }).reason, 'Мастер заболел');
  });
});
