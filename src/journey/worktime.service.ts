import { inLocale, money, tr, type Message } from '../i18n/i18n.js';
import { confidentialityPending } from './confidentiality.js';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { sendTelegramMessage, telegramConfig } from '../notifications/telegram.js';
import { type StageKey, definitionOf } from './catalog.js';
import { activeProvider } from '../payments/providers.js';
import { billingSettings } from '../payments/wallet.js';
import { IDLE_MS, WARN_SHARE, WORKABLE_STATUSES, effectiveStatus, minutesOf, plannedAmount, summarize, weekStartOf, withoutResult, type Terms } from './worktime.js';

const managers = new Set(['owner', 'manager']);
const termsSelect = { payKind: true, fixedAmountTiyn: true, hourlyRateTiyn: true, hourLimit: true, onlyResultTime: true } as const;
const tenge = (tiyn: number) => tiyn / 100;

/** Time tracking, timesheets and payments due for specialists on stages. */
@Injectable()
export class WorktimeService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Records activity of an active assignment: extends the current interval if the specialist was active in the last 5 minutes,
   * otherwise starts a new one. Stops at the hour limit. Called for heartbeats from the stage page and for actions on the stage.
   */
  async touch(assignmentId: string, action: boolean, now = new Date()): Promise<{ tracking: boolean; limitReached: boolean }> {
    // One assignment at a time: two tabs or a heartbeat and an action at the same moment must not open two intervals.
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`time:${assignmentId}`}))`;
      const assignment = await tx.stageAssignment.findUnique({
        where: { id: assignmentId },
        select: { id: true, status: true, projectId: true, userId: true, limitWarnedAt: true, weeklyHourLimit: true, ...termsSelect, stage: { select: { stageKey: true } }, project: { select: { name: true, ownerUserId: true } } },
      });
      if (!assignment || assignment.status !== 'active') return { tracking: false, limitReached: false, warn: null };
      const entries = await tx.timeEntry.findMany({ where: { assignmentId }, select: { startedAt: true, endedAt: true } });
      const used = entries.reduce((sum, entry) => sum + minutesOf(entry), 0);
      const limit = assignment.hourLimit ? assignment.hourLimit * 60 : null;
      if (limit !== null && used >= limit) return { tracking: false, limitReached: true, warn: null };
      if (assignment.weeklyHourLimit) {
        const week = entries.filter((entry) => entry.startedAt >= weekStartOf(now)).reduce((sum, entry) => sum + minutesOf(entry), 0);
        if (week >= assignment.weeklyHourLimit * 60) return { tracking: false, limitReached: true, warn: null };
      }
      // The newest interval of any kind: a tracked one is extended only if nothing (a manual entry) came after it, and a new
      // interval never starts inside time already counted.
      const last = await tx.timeEntry.findFirst({ where: { assignmentId }, orderBy: { endedAt: 'desc' }, select: { id: true, endedAt: true, source: true } });
      if (last && last.endedAt.getTime() >= now.getTime()) return { tracking: true, limitReached: false, warn: null };
      if (last && last.source === 'tracked' && now.getTime() - last.endedAt.getTime() <= IDLE_MS) {
        await tx.timeEntry.update({ where: { id: last.id }, data: { endedAt: now, ...(action ? { actions: { increment: 1 } } : {}) } });
      } else {
        const startedAt = new Date(Math.max(now.getTime() - (action ? 0 : 60_000), last?.endedAt.getTime() ?? 0));
        await tx.timeEntry.create({ data: { assignmentId, projectId: assignment.projectId, startedAt, endedAt: now, source: 'tracked', actions: action ? 1 : 0 } });
      }
      let warn: null | { title: string; projectName: string; hourLimit: number | null; recipients: string[] } = null;
      if (limit !== null && !assignment.limitWarnedAt && used + 1 >= limit * WARN_SHARE) {
        await tx.stageAssignment.update({ where: { id: assignmentId }, data: { limitWarnedAt: now } });
        warn = {
          title: definitionOf(assignment.stage.stageKey as StageKey)?.title ?? assignment.stage.stageKey, projectName: assignment.project.name, hourLimit: assignment.hourLimit,
          recipients: [...new Set([assignment.project.ownerUserId, assignment.userId].filter((id): id is string => Boolean(id)))],
        };
      }
      return { tracking: true, limitReached: false, warn };
    });
    if (result.warn) {
      const { title, projectName, hourLimit, recipients } = result.warn;
      const text = () => tr("На этапе «{0}» в проекте «{1}» использовано 80% лимита часов ({2} ч). Когда лимит закончится, учёт времени остановится, пока владелец его не увеличит.", [tr(title), projectName, hourLimit]);
      for (const userId of recipients) await this.notify(userId, text);
    }
    return { tracking: result.tracking, limitReached: result.limitReached };
  }

  private async notify(userId: string | null, text: Message) {
    const config = telegramConfig();
    if (!config || !userId) return;
    const identity = await this.prisma.externalIdentity.findUnique({ where: { userId_provider: { userId, provider: 'telegram' } }, select: { chatId: true, user: { select: { locale: true } } } });
    if (identity) await sendTelegramMessage(config, identity.chatId, inLocale(identity.user.locale, text)).catch(() => undefined);
  }


  /**
   * The caller's active assignment on the stage, if time may be counted on it now. Tracking runs only while there is work:
   * an active or published project and a stage not yet accepted or skipped. A manual entry for earlier work is also taken
   * on a paused project, but not on a cancelled or archived one or a skipped stage.
   */
  private async activeAssignment(userId: string, projectId: string, stageKey: string, purpose: 'track' | 'manual') {
    const row = await this.prisma.stageAssignment.findFirst({
      where: { projectId, userId, status: 'active', stage: { stageKey } },
      select: { id: true, confidentialityText: true, confidentialityAcceptedHash: true, stage: { select: { status: true } }, project: { select: { status: true } } },
    });
    // Time is not counted while the stage is closed for unaccepted confidentiality terms.
    if (!row || confidentialityPending(row)) return null;
    const open = purpose === 'track'
      ? ['active', 'live'].includes(row.project.status) && WORKABLE_STATUSES.includes(row.stage.status)
      : !['cancelled', 'archived'].includes(row.project.status) && row.stage.status !== 'skipped';
    return open ? { id: row.id } : null;
  }

  /** Heartbeat from an open stage page with recent input. A no-op for anyone without an active assignment on the stage. */
  async heartbeat(userId: string, projectId: string, stageKey: string) {
    const assignment = await this.activeAssignment(userId, projectId, stageKey, 'track');
    if (!assignment) return { data: { tracking: false, limitReached: false } };
    return { data: await this.touch(assignment.id, false) };
  }

  /** For actions made through the API (drafts, AI requests, submissions, suggestions). */
  async recordAction(userId: string, projectId: string, stageKey: string) {
    const assignment = await this.activeAssignment(userId, projectId, stageKey, 'track');
    if (assignment) await this.touch(assignment.id, true);
  }

  private async viewer(userId: string, projectId: string) {
    const member = await this.prisma.projectMember.findFirst({ where: { projectId, userId, status: 'active' }, select: { role: true } });
    return { manager: Boolean(member && managers.has(member.role)), member: Boolean(member) };
  }

  /** Timesheets of a stage: the owner sees every specialist, a specialist only themself. */
  async timesheet(userId: string, projectId: string, stageKey: string) {
    const viewer = await this.viewer(userId, projectId);
    const rows = await this.prisma.stageAssignment.findMany({
      where: { projectId, stage: { stageKey }, status: { in: ['active', 'completed'] }, ...(viewer.manager ? {} : { userId }) },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, role: true, status: true, email: true, userId: true, weeklyHourLimit: true, revisionsIncluded: true, ...termsSelect,
        user: { select: { name: true } },
        timeEntries: { orderBy: { startedAt: 'desc' }, take: 200 },
        payments: { orderBy: { createdAt: 'desc' }, select: { id: true, basis: true, minutes: true, amountTiyn: true, feeTiyn: true, payoutTiyn: true, status: true, paidAt: true, paidOutAt: true, stageVersion: true, createdAt: true } },
      },
    });
    if (!viewer.manager && rows.length === 0 && !viewer.member) throw new NotFoundException('STAGE_NOT_FOUND');
    const now = new Date();
    const settings = await billingSettings(this.prisma);
    return {
      data: {
        canDecide: viewer.manager,
        payOnline: activeProvider() !== null, specialistFeePercent: settings.specialistFeeBp / 100,
        assignments: rows.map((row) => {
          const terms: Terms = row;
          const summary = summarize(row.timeEntries, terms, now);
          return {
            id: row.id, role: row.role, status: row.status, name: row.userId === userId ? 'Вы' : row.user?.name || row.email, isYou: row.userId === userId,
            terms: {
              payKind: row.payKind, fixedAmount: row.fixedAmountTiyn === null ? null : tenge(row.fixedAmountTiyn), hourlyRate: row.hourlyRateTiyn === null ? null : tenge(row.hourlyRateTiyn),
              hourLimit: row.hourLimit, weeklyHourLimit: row.weeklyHourLimit, revisionsIncluded: row.revisionsIncluded, onlyResultTime: row.onlyResultTime,
            },
            summary: { ...summary, amountDue: tenge(summary.amountDueTiyn) },
            entries: row.timeEntries.map((entry) => ({
              id: entry.id, startedAt: entry.startedAt, endedAt: entry.endedAt, minutes: minutesOf(entry), source: entry.source, actions: entry.actions,
              withoutResult: withoutResult(entry), note: entry.note, status: effectiveStatus(entry, now), ownerComment: entry.ownerComment, specialistReply: entry.specialistReply,
            })),
            payments: row.payments.map((payment) => ({ ...payment, amount: tenge(payment.amountTiyn), fee: payment.feeTiyn === null ? null : tenge(payment.feeTiyn), payout: payment.payoutTiyn === null ? null : tenge(payment.payoutTiyn) })),
          };
        }),
      },
    };
  }

  async addManual(userId: string, projectId: string, stageKey: string, input: { date: Date; minutes: number; note: string }) {
    const assignment = await this.activeAssignment(userId, projectId, stageKey, 'manual');
    if (!assignment) throw new ForbiddenException('TIME_ENTRY_FORBIDDEN');
    const now = Date.now();
    const endsAt = new Date(input.date.getTime() + input.minutes * 60_000);
    // Only work already done, within the last 14 days: an entry reaching into the future would be counted again by tracking.
    if (endsAt.getTime() > now || now - input.date.getTime() > 14 * 86_400_000) throw new BadRequestException('TIME_ENTRY_DATE_INVALID');
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`time:${assignment.id}`}))`;
      // The same minutes cannot be counted twice (once tracked, once entered by hand).
      const overlap = await tx.timeEntry.count({ where: { assignmentId: assignment.id, startedAt: { lt: endsAt }, endedAt: { gt: input.date } } });
      if (overlap) throw new ConflictException('TIME_ENTRY_OVERLAPS');
      // The limits the owner set hold for hand-entered time as for tracked time.
      const terms = await tx.stageAssignment.findUniqueOrThrow({ where: { id: assignment.id }, select: { hourLimit: true, weeklyHourLimit: true } });
      const entries = await tx.timeEntry.findMany({ where: { assignmentId: assignment.id }, select: { startedAt: true, endedAt: true } });
      if (terms.hourLimit && entries.reduce((sum, entry) => sum + minutesOf(entry), 0) + input.minutes > terms.hourLimit * 60) throw new ConflictException('TIME_LIMIT_REACHED');
      if (terms.weeklyHourLimit) {
        const from = weekStartOf(input.date); const to = new Date(from.getTime() + 7 * 86_400_000);
        const week = entries.filter((entry) => entry.startedAt >= from && entry.startedAt < to).reduce((sum, entry) => sum + minutesOf(entry), 0);
        if (week + input.minutes > terms.weeklyHourLimit * 60) throw new ConflictException('TIME_WEEKLY_LIMIT_REACHED');
      }
      await tx.timeEntry.create({ data: { assignmentId: assignment.id, projectId, startedAt: input.date, endedAt: endsAt, source: 'manual', note: input.note } });
    });
    return this.timesheet(userId, projectId, stageKey);
  }

  private async entryFor(projectId: string, entryId: string) {
    const entry = await this.prisma.timeEntry.findFirst({ where: { id: entryId, projectId }, select: { id: true, status: true, createdAt: true, assignment: { select: { userId: true, status: true, stage: { select: { stageKey: true } } } } } });
    if (!entry) throw new NotFoundException('TIME_ENTRY_NOT_FOUND');
    return entry;
  }

  /** Owner approves or disputes an entry; a payment already created for the stage is not changed. */
  async decideEntry(userId: string, projectId: string, entryId: string, status: 'approved' | 'disputed', comment: string | null) {
    if (!(await this.viewer(userId, projectId)).manager) throw new ForbiddenException('TIME_DECISION_FORBIDDEN');
    const entry = await this.entryFor(projectId, entryId);
    if (status === 'disputed' && !comment) throw new BadRequestException('COMMENT_REQUIRED');
    await this.prisma.$transaction([
      this.prisma.timeEntry.update({ where: { id: entry.id }, data: { status, ownerComment: comment, decidedAt: new Date() } }),
      this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: status === 'approved' ? 'time_approved' : 'time_disputed', stageKey: entry.assignment.stage.stageKey, details: { entryId } } }),
    ]);
    if (status === 'disputed' && entry.assignment.userId) await this.notify(entry.assignment.userId, () => tr("Владелец оспорил запись времени на этапе «{0}»: {1}", [tr(definitionOf(entry.assignment.stage.stageKey as StageKey)?.title ?? ''), comment]));
    return this.timesheet(userId, projectId, entry.assignment.stage.stageKey);
  }

  async replyToDispute(userId: string, projectId: string, entryId: string, reply: string) {
    const entry = await this.entryFor(projectId, entryId);
    if (entry.assignment.userId !== userId) throw new ForbiddenException('TIME_ENTRY_FORBIDDEN');
    if (entry.status !== 'disputed') throw new ConflictException('TIME_ENTRY_NOT_DISPUTED');
    await this.prisma.timeEntry.update({ where: { id: entry.id }, data: { specialistReply: reply } });
    return this.timesheet(userId, projectId, entry.assignment.stage.stageKey);
  }

  /**
   * On acceptance of a stage: what each paid specialist on it is owed. Fixed price — the amount from the terms;
   * hourly — approved (and, if set, productive) minutes within the limit × rate.
   */
  async paymentsOnAccept(tx: Pick<PrismaService, 'stageAssignment' | 'stagePayment' | 'timeEntry'>, stageId: string, versionNumber: number) {
    const now = new Date();
    // Accepting the stage accepts the work behind it: time the owner has not reviewed yet counts as approved.
    // Disputed time stays out. Without this, the last days of work (not yet auto-approved) would never be paid.
    await tx.timeEntry.updateMany({ where: { assignment: { stageId, status: 'active' }, status: 'pending' }, data: { status: 'approved', decidedAt: now } });
    const assignments = await tx.stageAssignment.findMany({ where: { stageId, status: 'active', payKind: { not: 'none' } }, select: { id: true, projectId: true, ...termsSelect, timeEntries: true } });
    for (const assignment of assignments) {
      const summary = summarize(assignment.timeEntries, assignment, now);
      if (summary.amountDueTiyn <= 0) continue;
      await tx.stagePayment.create({ data: { assignmentId: assignment.id, projectId: assignment.projectId, basis: assignment.payKind, minutes: assignment.payKind === 'hourly' ? summary.payableMinutes : null, amountTiyn: summary.amountDueTiyn, stageVersion: versionNumber } });
    }
  }

  /**
   * Work on a stage stops without its acceptance: the stage is skipped, the specialist is removed, or the project is
   * cancelled or archived. Hourly time worked so far is owed as at acceptance (time not reviewed counts, disputed time
   * stays out). A fixed price is owed for an accepted result only; a specialist who disagrees opens a dispute.
   * Call inside the transaction that ends the assignments, before their status changes. Returns the payments created.
   */
  async paymentsOnStop(tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0], assignmentIds: string[], reason: 'stage_skipped' | 'revoked' | 'project_closed'): Promise<Array<{ assignmentId: string; userId: string | null; amountTiyn: number; stageKey: string; projectName: string }>> {
    const created: Array<{ assignmentId: string; userId: string | null; amountTiyn: number; stageKey: string; projectName: string }> = [];
    const now = new Date();
    for (const id of assignmentIds) {
      // The same lock as time tracking: no interval is added while the time is being settled, and a second stop waits.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`time:${id}`}))`;
      const assignment = await tx.stageAssignment.findFirst({
        where: { id, status: 'active', payKind: 'hourly' },
        select: { id: true, projectId: true, userId: true, ...termsSelect, timeEntries: true, stage: { select: { stageKey: true } }, project: { select: { name: true } } },
      });
      if (!assignment) continue;
      await tx.timeEntry.updateMany({ where: { assignmentId: id, status: 'pending' }, data: { status: 'approved', decidedAt: now } });
      const entries = assignment.timeEntries.map((entry) => (entry.status === 'pending' ? { ...entry, status: 'approved' } : entry));
      const summary = summarize(entries, assignment, now);
      if (summary.amountDueTiyn <= 0) continue;
      await tx.stagePayment.create({ data: { assignmentId: id, projectId: assignment.projectId, basis: 'hourly', minutes: summary.payableMinutes, amountTiyn: summary.amountDueTiyn, stageVersion: null } });
      await tx.projectEvent.create({ data: { projectId: assignment.projectId, type: 'specialist_time_settled', stageKey: assignment.stage.stageKey, details: { assignmentId: id, reason, minutes: summary.payableMinutes, amount: tenge(summary.amountDueTiyn) } } });
      created.push({ assignmentId: id, userId: assignment.userId, amountTiyn: summary.amountDueTiyn, stageKey: assignment.stage.stageKey, projectName: assignment.project.name });
    }
    return created;
  }

  /** Tells each specialist what is now owed for the time they worked on a stage that stopped. */
  async notifySettled(settled: Array<{ userId: string | null; amountTiyn: number; stageKey: string; projectName: string }>) {
    for (const item of settled) {
      await this.notify(item.userId, () => tr("Работа на этапе «{0}» в проекте «{1}» остановлена. Ваше время учтено: владельцу выставлено к оплате {2} ₸.", [tr(definitionOf(item.stageKey as StageKey)?.title ?? item.stageKey), item.projectName, money(item.amountTiyn)]));
    }
  }

  /**
   * Time on the stage nobody has reviewed yet. Accepting the stage accepts it (paymentsOnAccept), so the owner sees it
   * first: minutes, how many of them were entered by hand, and what they add to the payments due.
   */
  async pendingOnStage(stageId: string): Promise<{ minutes: number; manualMinutes: number; amount: number } | null> {
    const now = new Date();
    const rows = await this.prisma.stageAssignment.findMany({ where: { stageId, status: 'active', payKind: 'hourly' }, select: { ...termsSelect, timeEntries: true } });
    let minutes = 0; let manualMinutes = 0; let amountTiyn = 0;
    for (const row of rows) {
      const pending = row.timeEntries.filter((entry) => effectiveStatus(entry, now) === 'pending');
      if (!pending.length) continue;
      minutes += pending.reduce((sum, entry) => sum + minutesOf(entry), 0);
      manualMinutes += pending.filter((entry) => entry.source === 'manual').reduce((sum, entry) => sum + minutesOf(entry), 0);
      const before = summarize(row.timeEntries, row, now).amountDueTiyn;
      const after = summarize(row.timeEntries.map((entry) => (entry.status === 'pending' ? { ...entry, status: 'approved' } : entry)), row, now).amountDueTiyn;
      amountTiyn += after - before;
    }
    return minutes ? { minutes, manualMinutes, amount: tenge(amountTiyn) } : null;
  }

  /** Until payments go through the platform, the owner marks what was paid directly. */
  async markPaid(userId: string, projectId: string, paymentId: string) {
    if (!(await this.viewer(userId, projectId)).manager) throw new ForbiddenException('PAYMENT_FORBIDDEN');
    const payment = await this.prisma.stagePayment.findFirst({ where: { id: paymentId, projectId }, select: { id: true, status: true, amountTiyn: true, assignment: { select: { userId: true, stage: { select: { stageKey: true } } } } } });
    if (!payment) throw new NotFoundException('PAYMENT_NOT_FOUND');
    // An open online payment may be abandoned; marking it paid directly is allowed. If the online payment still goes
    // through later, settlement records it as a duplicate for staff to return (PaymentsService.settleStagePayment).
    if (payment.status !== 'due' && payment.status !== 'checkout') throw new ConflictException('PAYMENT_NOT_DUE');
    await this.prisma.$transaction([
      this.prisma.stagePayment.update({ where: { id: payment.id }, data: { status: 'paid_direct', paidAt: new Date(), markedByUserId: userId } }),
      this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'specialist_paid_direct', stageKey: payment.assignment.stage.stageKey, details: { paymentId, amount: tenge(payment.amountTiyn) } } }),
    ]);
    if (payment.assignment.userId) await this.notify(payment.assignment.userId, () => tr("Владелец отметил оплату {0} ₸ за этап «{1}».", [money(payment.amountTiyn), tr(definitionOf(payment.assignment.stage.stageKey as StageKey)?.title ?? '')]));
    return this.timesheet(userId, projectId, payment.assignment.stage.stageKey);
  }

  /** Planned, due and paid amounts for the project estimate. */
  async projectSummary(projectId: string) {
    const rows = await this.prisma.stageAssignment.findMany({ where: { projectId, payKind: { not: 'none' }, status: { in: ['invited', 'active', 'completed'] } }, select: { ...termsSelect, payments: { select: { amountTiyn: true, status: true } } } });
    let planned = 0, due = 0, paid = 0, openEnded = 0;
    for (const row of rows) {
      planned += plannedAmount(row);
      if (row.payKind === 'hourly' && !row.hourLimit) openEnded += 1;
      for (const payment of row.payments) { if (payment.status === 'due' || payment.status === 'checkout') due += payment.amountTiyn; if (['paid_direct', 'paid', 'held', 'paid_out'].includes(payment.status)) paid += payment.amountTiyn; }
    }
    return { specialists: rows.length, planned: tenge(planned), openEnded, due: tenge(due), paid: tenge(paid) };
  }
}
