// The owner's side of online booking beyond the list of bookings: time nobody can book (days off, holidays, sick days),
// bookings taken by phone or in person, and the free time to put them in. Works on the published site's schedule, at once,
// without rebuilding the site: the booking pages read closed time and bookings from the database on every request.
import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import type { SiteArtifact } from '../journey/artifacts.js';
import { localDay, slotsFor, zonedTime, type BookingConfig } from '../journey/schedule.js';
import { busyBetween, createBooking } from '../sites/booking-store.js';

const manageRoles = new Set(['owner', 'manager']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;
/** A closed stretch is at most a season long: longer means the schedule itself should change. */
const BLOCK_MAX_DAYS = 120;
const BLOCKS_MAX = 200;

const clean = (value: unknown) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f]/g, ' ').trim() : '');

function dateValue(raw: unknown, code: string): Date {
  const date = typeof raw === 'string' ? new Date(raw) : new Date(NaN);
  if (Number.isNaN(date.getTime())) throw new BadRequestException(code);
  return date;
}

@Injectable()
export class BookingAdminService {
  constructor(private readonly prisma: PrismaService) {}

  /** The published booking schedule of a project the caller manages; null config — booking is not live. */
  private async load(userId: string, projectId: string) {
    if (!uuid.test(projectId)) throw new NotFoundException('PROJECT_NOT_FOUND');
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, members: { some: { userId, status: 'active' } } },
      select: { id: true, status: true, members: { where: { userId, status: 'active' }, select: { role: true } }, publication: { select: { id: true, status: true, buildVersionId: true } } },
    });
    if (!project) throw new NotFoundException('PROJECT_NOT_FOUND');
    if (!manageRoles.has(project.members[0]?.role ?? '')) throw new ForbiddenException('BOOKINGS_FORBIDDEN');
    let config: BookingConfig | null = null;
    if (project.publication?.status === 'live') {
      const version = await this.prisma.stageArtifactVersion.findUnique({ where: { id: project.publication.buildVersionId }, select: { content: true } });
      config = (version?.content as unknown as SiteArtifact | undefined)?.meta?.booking ?? null;
    }
    return { project, config, publicationId: project.publication?.id ?? null };
  }

  private live(ctx: Awaited<ReturnType<BookingAdminService['load']>>) {
    if (!ctx.config || !ctx.publicationId) throw new ConflictException('BOOKING_NOT_LIVE');
    return { config: ctx.config, site: { publicationId: ctx.publicationId, projectId: ctx.project.id } };
  }

  /** Closed time from now on, with the masters and the time zone to show it in. */
  async blocks(userId: string, projectId: string) {
    const ctx = await this.load(userId, projectId);
    const rows = await this.prisma.bookingBlock.findMany({ where: { projectId, endsAt: { gt: new Date() } }, orderBy: { startsAt: 'asc' }, take: BLOCKS_MAX, select: { id: true, masterKey: true, startsAt: true, endsAt: true, note: true } });
    const masters = ctx.config?.schedule.masters.map((master) => ({ key: master.key, name: master.name })) ?? [];
    return {
      data: {
        live: Boolean(ctx.config), timezone: ctx.config?.schedule.timezone ?? null, masters,
        services: ctx.config?.schedule.services.map((service) => ({ name: service.name, minutes: service.minutes })) ?? [],
        blocks: rows.map((row) => ({ ...row, masterName: row.masterKey ? masters.find((master) => master.key === row.masterKey)?.name ?? null : null })),
      },
    };
  }

  /**
   * Closes time for one master or for the whole place. Bookings already in that time are not cancelled: they are returned
   * so the owner decides — call the client, or cancel the booking.
   */
  async addBlock(userId: string, projectId: string, raw: unknown) {
    const ctx = await this.load(userId, projectId);
    const { config } = this.live(ctx);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => !['masterKey', 'from', 'to', 'note'].includes(key))) throw new BadRequestException('INVALID_REQUEST_BODY');
    const input = raw as Record<string, unknown>;
    const masterKey = input.masterKey === null || input.masterKey === undefined ? null : clean(input.masterKey);
    if (masterKey !== null && !config.schedule.masters.some((master) => master.key === masterKey)) throw new BadRequestException('MASTER_NOT_FOUND');
    const from = dateValue(input.from, 'BLOCK_TIME_INVALID');
    const to = dateValue(input.to, 'BLOCK_TIME_INVALID');
    if (to <= from || to.getTime() <= Date.now() || to.getTime() - from.getTime() > BLOCK_MAX_DAYS * DAY_MS) throw new BadRequestException('BLOCK_TIME_INVALID');
    const note = clean(input.note).slice(0, 200) || null;
    if (await this.prisma.bookingBlock.count({ where: { projectId, endsAt: { gt: new Date() } } }) >= BLOCKS_MAX) throw new ConflictException('BLOCKS_TOO_MANY');
    const block = await this.prisma.$transaction(async (tx) => {
      const created = await tx.bookingBlock.create({ data: { projectId, masterKey, startsAt: from, endsAt: to, note, createdByUserId: userId }, select: { id: true, masterKey: true, startsAt: true, endsAt: true, note: true } });
      await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'booking_time_closed', details: { blockId: created.id, masterKey, from: from.toISOString(), to: to.toISOString() } } });
      return created;
    });
    const conflicts = await this.prisma.booking.findMany({
      where: { projectId, status: 'booked', startsAt: { lt: to }, endsAt: { gt: from }, ...(masterKey ? { masterKey } : {}) },
      orderBy: { startsAt: 'asc' }, take: 50,
      select: { id: true, serviceName: true, masterName: true, startsAt: true, clientName: true, clientPhone: true },
    });
    return { data: { block, conflicts } };
  }

  async removeBlock(userId: string, projectId: string, blockId: string) {
    await this.load(userId, projectId);
    if (!uuid.test(blockId)) throw new NotFoundException('BLOCK_NOT_FOUND');
    const removed = await this.prisma.bookingBlock.deleteMany({ where: { id: blockId, projectId } });
    if (!removed.count) throw new NotFoundException('BLOCK_NOT_FOUND');
    await this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'booking_time_opened', details: { blockId } } });
    return this.blocks(userId, projectId);
  }

  /** Free start times on one day for the owner's form: the site's slots, without the notice clients must give. */
  async slots(userId: string, projectId: string, query: { service?: string; master?: string; day?: string }) {
    const ctx = await this.load(userId, projectId);
    const { config, site } = this.live(ctx);
    const service = config.schedule.services.find((item) => item.name === query.service);
    if (!service) throw new BadRequestException('SERVICE_NOT_FOUND');
    const master = query.master && query.master !== 'any' ? query.master : null;
    if (master && !config.schedule.masters.some((item) => item.key === master)) throw new BadRequestException('MASTER_NOT_FOUND');
    const day = query.day && /^\d{4}-\d{2}-\d{2}$/.test(query.day) ? query.day : localDay(new Date(), config.schedule.timezone);
    const start = zonedTime(day, 0, config.schedule.timezone);
    const busy = await busyBetween(this.prisma, site, new Date(start.getTime() - DAY_MS), new Date(start.getTime() + 2 * DAY_MS));
    const slots = slotsFor(config.schedule, service.name, master, day, busy, new Date(), { ignoreNotice: true });
    return { data: { day, timezone: config.schedule.timezone, slots: slots.map((slot) => ({ startsAt: slot.startsAt, endsAt: slot.endsAt, masterKeys: slot.masterKeys })) } };
  }

  /** A booking the owner took by phone or in person: it takes the time on the site at once. */
  async addBooking(userId: string, projectId: string, raw: unknown) {
    const ctx = await this.load(userId, projectId);
    const { config, site } = this.live(ctx);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => !['service', 'master', 'start', 'name', 'phone', 'comment'].includes(key))) throw new BadRequestException('INVALID_REQUEST_BODY');
    const input = raw as Record<string, unknown>;
    const service = config.schedule.services.findIndex((item) => item.name === input.service);
    if (service < 0) throw new BadRequestException('SERVICE_NOT_FOUND');
    const master = input.master === undefined || input.master === 'any' ? 'any' : clean(input.master);
    if (master !== 'any' && !config.schedule.masters.some((item) => item.key === master)) throw new BadRequestException('MASTER_NOT_FOUND');
    const start = dateValue(input.start, 'BOOKING_TIME_INVALID');
    const name = clean(input.name);
    const phone = clean(input.phone);
    const comment = clean(input.comment).slice(0, 300) || null;
    if (name.length < 2 || name.length > 80) throw new BadRequestException('CLIENT_NAME_INVALID');
    if (phone.replace(/\D/g, '').length < 5 || phone.length > 30) throw new BadRequestException('CLIENT_PHONE_INVALID');
    const ipHash = createHash('sha256').update(`owner:${userId}`).digest('hex');
    const result = await createBooking(this.prisma, site, config, { service, master, start, name, phone, comment, email: null }, ipHash, new Date(), { source: 'owner' });
    if (!result.ok) throw new ConflictException('BOOKING_SLOT_TAKEN');
    await this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'booking_added_by_owner', details: { bookingId: result.id } } });
    return { data: { id: result.id } };
  }
}
