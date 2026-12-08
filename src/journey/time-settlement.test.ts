import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { PrismaService } from '../database/prisma.service.js';
import { BillingService } from '../billing/billing.service.js';
import { JourneyCore } from './journey-core.js';
import { JourneyService } from './journey.service.js';
import { SpecialistsService } from './specialists.service.js';
import { WorktimeService } from './worktime.service.js';
import { StageAiService } from './stage-ai.service.js';
import { ChangeNoticesService } from './change-notices.service.js';
import { StageReviewService } from './stage-review.service.js';
import { weekStartOf } from './worktime.js';

describe('weekStartOf', () => {
  it('starts the week on Monday 00:00 UTC', () => {
    assert.equal(weekStartOf(new Date('2026-12-09T15:00:00Z')).toISOString(), '2026-12-07T00:00:00.000Z'); // Wednesday
    assert.equal(weekStartOf(new Date('2026-12-13T23:59:00Z')).toISOString(), '2026-12-07T00:00:00.000Z'); // Sunday
    assert.equal(weekStartOf(new Date('2026-12-07T00:00:00Z')).toISOString(), '2026-12-07T00:00:00.000Z'); // Monday
  });
});

/**
 * Time tracking and what a specialist is owed when work stops without an acceptance. Against DATABASE_URL; skipped without it.
 */
describe('specialist time and settlement (database)', async () => {
  let prisma: PrismaService | null = null;
  try { prisma = new PrismaService(); await prisma.$queryRaw`SELECT blocking FROM ai_reservations LIMIT 1`; } catch { prisma = null; }
  const skip = prisma ? false : 'database not available';
  const users: string[] = [];
  after(async () => {
    if (!prisma) return;
    await prisma.project.deleteMany({ where: { ownerUserId: { in: users } } });
    await prisma.workspace.deleteMany({ where: { ownerUserId: { in: users } } });
    await prisma.accountPlan.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  async function user(label: string) {
    const email = `${label}-${randomUUID()}@test.local`;
    const created = await prisma!.user.create({ data: { email, emailNormalized: email, passwordHash: 'x', emailVerifiedAt: new Date(), name: label } });
    users.push(created.id);
    return created;
  }

  /** A landing project with one stage in progress and an hourly specialist (6 000 ₸/h) working on it. */
  async function setup(terms: { hourLimit?: number | null; weeklyHourLimit?: number | null } = {}, stageKey = 'design') {
    const owner = await user('owner');
    const specialist = await user('designer');
    await prisma!.accountPlan.create({ data: { userId: owner.id, planKey: 'business' } });
    const workspace = await prisma!.workspace.create({ data: { ownerUserId: owner.id, name: 'W' } });
    const project = await prisma!.project.create({ data: { workspaceId: workspace.id, ownerUserId: owner.id, name: 'Салон', startMode: 'build', status: 'active', projectType: 'landing', routeVersion: '1.0.0' } });
    await prisma!.projectMember.create({ data: { projectId: project.id, userId: owner.id, role: 'owner' } });
    const stage = await prisma!.projectStage.create({ data: { projectId: project.id, stageKey, definitionVersion: '1', position: 0, status: 'in_progress' } });
    const assignment = await prisma!.stageAssignment.create({ data: {
      projectId: project.id, stageId: stage.id, userId: specialist.id, email: specialist.email, role: 'lead', status: 'active',
      inviteTokenHash: randomUUID().replace(/-/g, ''), inviteExpiresAt: new Date(Date.now() + 86_400_000), invitedByUserId: owner.id,
      payKind: 'hourly', hourlyRateTiyn: 600_000, hourLimit: terms.hourLimit ?? null, weeklyHourLimit: terms.weeklyHourLimit ?? null,
    } });
    return { owner, specialist, project, stage, assignment };
  }

  function services() {
    const billing = new BillingService(prisma!);
    const worktime = new WorktimeService(prisma!);
    const core = new JourneyCore(prisma!, billing);
    core.provider = null;
    const stageAi = new StageAiService(prisma!, core, worktime);
    const journey = new JourneyService(prisma!, billing, worktime, core, stageAi, new ChangeNoticesService(prisma!, core), new StageReviewService(prisma!, core, stageAi));
    return { worktime, journey, specialists: new SpecialistsService(prisma!, billing, worktime) };
  }

  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const entries = (assignmentId: string) => prisma!.timeEntry.findMany({ where: { assignmentId }, orderBy: { startedAt: 'asc' } });

  it('takes a manual entry only for work already done and within the limits', { skip }, async () => {
    const { worktime } = services();
    const { project, specialist, assignment } = await setup({ hourLimit: 3, weeklyHourLimit: 1 });
    const add = (date: Date, minutes: number) => worktime.addManual(specialist.id, project.id, 'design', { date, minutes, note: 'Работа над макетом' });
    // Started a minute ago for an hour: it would end in the future, where tracking would count the same minutes again.
    await assert.rejects(add(ago(1), 60), /TIME_ENTRY_DATE_INVALID/);
    await add(ago(100), 50);
    await assert.rejects(add(ago(80), 20), /TIME_ENTRY_OVERLAPS/);
    // The weekly limit (1 h) holds for hand-entered time: 50 + 20 minutes in one week is too much.
    if (ago(100) >= weekStartOf(new Date())) await assert.rejects(add(ago(45), 20), /TIME_WEEKLY_LIMIT_REACHED/);
    assert.equal((await entries(assignment.id)).length, 1);
  });

  it('never extends tracking across a manual entry and opens one interval for parallel heartbeats', { skip }, async () => {
    const { worktime } = services();
    const { assignment } = await setup();
    const t0 = new Date();
    await worktime.touch(assignment.id, true, new Date(t0.getTime() - 20 * 60_000));
    // A manual entry right after the tracked minute; the next heartbeat is within the idle window of the tracked one.
    await prisma!.timeEntry.create({ data: { assignmentId: assignment.id, projectId: assignment.projectId, startedAt: new Date(t0.getTime() - 20 * 60_000), endedAt: new Date(t0.getTime() - 17 * 60_000), source: 'manual', note: 'созвон' } });
    await worktime.touch(assignment.id, false, new Date(t0.getTime() - 16 * 60_000));
    const rows = await entries(assignment.id);
    assert.equal(rows.length, 3);
    // The new tracked interval starts where the manual one ended, not inside it.
    assert.ok(rows[2]!.startedAt.getTime() >= rows[1]!.endedAt.getTime());

    const parallel = await setup();
    const now = new Date();
    await Promise.all([worktime.touch(parallel.assignment.id, false, now), worktime.touch(parallel.assignment.id, true, now), worktime.touch(parallel.assignment.id, false, now)]);
    assert.equal((await entries(parallel.assignment.id)).length, 1);
  });

  it('counts time only while there is work: not on a paused project, not on an accepted or skipped stage', { skip }, async () => {
    const { worktime } = services();
    const { project, stage, specialist, assignment } = await setup();
    assert.equal((await worktime.heartbeat(specialist.id, project.id, 'design')).data.tracking, true);
    await prisma!.project.update({ where: { id: project.id }, data: { status: 'paused' } });
    assert.equal((await worktime.heartbeat(specialist.id, project.id, 'design')).data.tracking, false);
    await prisma!.project.update({ where: { id: project.id }, data: { status: 'active' } });
    await prisma!.projectStage.update({ where: { id: stage.id }, data: { status: 'approved' } });
    assert.equal((await worktime.heartbeat(specialist.id, project.id, 'design')).data.tracking, false);
    assert.equal((await entries(assignment.id)).length, 1);
  });

  it('removing a specialist makes the hourly time worked so far due, once', { skip }, async () => {
    const { worktime, specialists } = services();
    const { owner, project, stage, assignment } = await setup();
    await prisma!.timeEntry.createMany({ data: [
      { assignmentId: assignment.id, projectId: project.id, startedAt: ago(200), endedAt: ago(140), source: 'tracked', actions: 2, status: 'approved' },
      { assignmentId: assignment.id, projectId: project.id, startedAt: ago(120), endedAt: ago(90), source: 'manual', note: 'созвон' },
      { assignmentId: assignment.id, projectId: project.id, startedAt: ago(80), endedAt: ago(70), source: 'tracked', actions: 1, status: 'disputed' },
    ] });
    // Before the stop the owner sees what accepting the stage would also accept: 30 unreviewed minutes = 3 000 ₸.
    assert.deepEqual(await worktime.pendingOnStage(stage.id), { minutes: 30, manualMinutes: 30, amount: 3000 });
    await Promise.all([specialists.revoke(owner.id, project.id, assignment.id), specialists.revoke(owner.id, project.id, assignment.id).catch(() => undefined)]);
    const payments = await prisma!.stagePayment.findMany({ where: { assignmentId: assignment.id } });
    // 60 approved + 30 not reviewed; the disputed 10 minutes stay out: 1.5 h × 6 000 ₸.
    assert.equal(payments.length, 1);
    assert.deepEqual([payments[0]!.basis, payments[0]!.minutes, payments[0]!.amountTiyn, payments[0]!.status], ['hourly', 90, 900_000, 'due']);
    assert.equal(await worktime.pendingOnStage(stage.id), null);
  });

  it('skipping the stage ends the specialists\' work and makes their time due; cancelling the project does the same', { skip }, async () => {
    const { journey } = services();
    const skipped = await setup({}, 'concept');
    await prisma!.timeEntry.create({ data: { assignmentId: skipped.assignment.id, projectId: skipped.project.id, startedAt: ago(70), endedAt: ago(10), source: 'tracked', actions: 3 } });
    await journey.skip(skipped.owner.id, skipped.project.id, 'concept', 'Документ для партнёров пока не нужен');
    const after = await prisma!.stageAssignment.findUniqueOrThrow({ where: { id: skipped.assignment.id } });
    assert.equal(after.status, 'completed');
    assert.ok(after.readUntil && after.readUntil > new Date());
    assert.equal((await prisma!.stagePayment.findMany({ where: { assignmentId: skipped.assignment.id } }))[0]?.amountTiyn, 600_000);

    const cancelled = await setup();
    await prisma!.timeEntry.create({ data: { assignmentId: cancelled.assignment.id, projectId: cancelled.project.id, startedAt: ago(40), endedAt: ago(10), source: 'tracked', actions: 1 } });
    await journey.setProjectStatus(cancelled.owner.id, cancelled.project.id, 'cancel', null);
    assert.equal((await prisma!.stageAssignment.findUniqueOrThrow({ where: { id: cancelled.assignment.id } })).status, 'revoked');
    assert.equal((await prisma!.stagePayment.findMany({ where: { assignmentId: cancelled.assignment.id } }))[0]?.amountTiyn, 300_000);
  });
});
