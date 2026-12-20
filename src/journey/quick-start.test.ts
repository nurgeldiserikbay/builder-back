import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { BillingService } from '../billing/billing.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { ProjectsService } from '../projects/projects.service.js';
import { PublishingService } from '../publishing/publishing.service.js';
import { ChangeNoticesService } from './change-notices.service.js';
import { JourneyCore } from './journey-core.js';
import { JourneyService } from './journey.service.js';
import { emptyFacts, normalizeFacts, priceText, quickIssues, quickSchedule, trialSlots, weekText, type QuickFacts } from './quick-start.js';
import { QuickStartService } from './quick-start.service.js';
import type { Schedule } from './schedule.js';
import { StageAiService } from './stage-ai.service.js';
import { StageReviewService } from './stage-review.service.js';
import { WorktimeService } from './worktime.service.js';

const facts: QuickFacts = {
  ...emptyFacts('Айна', 'Маникюр и уход за руками'), audience: 'Женщины, которые живут рядом', city: 'Алматы', phone: '+7 700 123 45 67', cancel: 'hours_24',
  services: [{ name: 'Маникюр', price: 7000, minutes: 60 }, { name: 'Педикюр', price: null, minutes: 90 }],
};

describe('Short path: facts', () => {
  it('keeps unfinished facts, drops rows without a name and refuses nonsense', () => {
    assert.deepEqual(normalizeFacts({ ...facts, services: [...facts.services, { name: ' ', price: null, minutes: 60 }] }), facts);
    for (const service of [{ name: 'A', price: -1, minutes: 60 }, { name: 'A', price: 1.5, minutes: 60 }, { name: 'A', price: 1, minutes: 7 }]) {
      assert.throws(() => normalizeFacts({ ...facts, services: [service] }), /FIELD_INVALID/);
    }
    assert.throws(() => normalizeFacts({ ...facts, services: [facts.services[0], { ...facts.services[0]!, name: 'маникюр' }] }), /FIELD_DUPLICATE/);
  });

  it('says what is missing: first for the booking page, then for the site', () => {
    const empty = quickIssues(emptyFacts('Айна', ''));
    assert.deepEqual(empty.filter((item) => item.need === 'booking').map((item) => item.key), ['services']);
    assert.deepEqual(empty.filter((item) => item.need === 'site').map((item) => item.key), ['whatYouDo', 'audience', 'phone', 'cancel']);
    assert.deepEqual(quickIssues(facts), []);
    assert.equal(quickIssues({ ...facts, week: facts.week.map((day) => day && { from: '10:00', to: '11:00' }) })[0]!.key, 'week');
  });

  it('writes prices and hours for people', () => {
    assert.equal(priceText(12500), '12 500 ₸');
    assert.equal(priceText(null), null);
    assert.equal(weekText(facts.week), 'Пн–Сб 10:00–19:00');
  });

  it('a trial booking takes its time and cancelling gives it back', () => {
    const now = new Date('2026-12-21T01:00:00Z'); // Monday 06:00 in Almaty
    const schedule = quickSchedule(facts);
    const free = trialSlots(schedule, [], 'Маникюр', '2026-12-21', now);
    const first = free[0]!;
    const trial = { id: 't', service: 'Маникюр', startsAt: first.startsAt.toISOString(), endsAt: first.endsAt.toISOString() };
    assert.ok(!trialSlots(schedule, [trial], 'Педикюр', '2026-12-21', now).some((slot) => slot.startsAt < first.endsAt && slot.endsAt > first.startsAt));
    assert.equal(trialSlots(schedule, [], 'Маникюр', '2026-12-21', now).length, free.length);
  });
});

describe('Short path (database)', async () => {
  let prisma: PrismaService | null = null;
  try { prisma = new PrismaService(); await prisma.$queryRaw`SELECT quick_start FROM projects LIMIT 1`; } catch { prisma = null; }
  const skip = prisma ? false : 'database not available';
  const users: string[] = [];
  after(async () => {
    if (!prisma) return;
    await prisma.project.deleteMany({ where: { ownerUserId: { in: users } } });
    await prisma.workspace.deleteMany({ where: { ownerUserId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });
  async function setup(projectType = 'booking') {
    const billing = new BillingService(prisma!);
    const core = new JourneyCore(prisma!, billing);
    core.provider = null;
    const worktime = new WorktimeService(prisma!);
    const ai = new StageAiService(prisma!, core, worktime);
    const journey = new JourneyService(prisma!, billing, worktime, core, ai, new ChangeNoticesService(prisma!, core), new StageReviewService(prisma!, core, ai));
    const email = `quick-${randomUUID()}@test.local`;
    const owner = await prisma!.user.create({ data: { email, emailNormalized: email, passwordHash: 'x', emailVerifiedAt: new Date(), name: 'Owner' } });
    users.push(owner.id);
    const workspace = await prisma!.workspace.create({ data: { ownerUserId: owner.id, name: 'W' } });
    await prisma!.workspaceMember.create({ data: { workspaceId: workspace.id, userId: owner.id, role: 'owner' } });
    const created = await new ProjectsService(prisma!, billing).create(owner.id, { workspaceId: workspace.id, name: 'Айна', summary: 'Делаю маникюр в Алматы', startMode: 'build', locale: 'ru', projectType } as never);
    return { owner, projectId: created.data.id, journey, billing, quick: new QuickStartService(prisma!, core, journey) };
  }

  it('from a service to a built site: facts, a trial booking, the stages filled and accepted', { skip }, async () => {
    const { owner, projectId, quick, journey, billing } = await setup();
    const start = await quick.view(owner.id, projectId);
    assert.equal(start.data.state, 'draft');
    assert.equal(start.data.facts.whatYouDo, 'Делаю маникюр в Алматы', 'the wizard story is carried over');
    await assert.rejects(quick.assemble(owner.id, projectId), /QUICK_START_INCOMPLETE:services/);

    await quick.save(owner.id, projectId, facts);
    assert.match((await quick.preview(owner.id, projectId)).data.html, /7 000 ₸/);
    const before = (await quick.slots(owner.id, projectId, 'Маникюр', null)).data;
    const slot = before.slots[0]!.startsAt.toISOString();
    // Two attempts at one time: one booking.
    const tries = await Promise.allSettled([quick.book(owner.id, projectId, 'Маникюр', slot), quick.book(owner.id, projectId, 'Маникюр', slot)]);
    assert.deepEqual(tries.map((item) => item.status).sort(), ['fulfilled', 'rejected']);
    const trial = (await quick.view(owner.id, projectId)).data.trials;
    assert.equal(trial.length, 1);
    assert.ok(!(await quick.slots(owner.id, projectId, 'Маникюр', before.day)).data.slots.some((item) => item.startsAt.toISOString() === slot));
    await quick.save(owner.id, projectId, { ...facts, city: 'Астана' });
    assert.equal((await quick.view(owner.id, projectId)).data.trials.length, 1, 'saving facts keeps the trial booking');
    await quick.cancel(owner.id, projectId, trial[0]!.id);
    assert.ok((await quick.slots(owner.id, projectId, 'Маникюр', before.day)).data.slots.some((item) => item.startsAt.toISOString() === slot));

    const result = await quick.assemble(owner.id, projectId);
    assert.deepEqual(result.data.stopped, null, JSON.stringify(result.data));
    assert.equal(result.data.built, true);
    const stages = await prisma!.projectStage.findMany({ where: { projectId }, select: { stageKey: true, status: true, currentVersionId: true, approvedVersionId: true } });
    const status = (key: string) => stages.find((stage) => stage.stageKey === key)!.status;
    assert.equal(status('schedule'), 'approved');
    assert.equal(status('idea'), 'skipped');
    // The site is built, not accepted and not published: that is the owner's decision.
    assert.equal(status('build'), 'in_progress');
    assert.equal(await prisma!.sitePublication.count({ where: { projectId } }), 0);
    const schedule = (await prisma!.stageArtifactVersion.findUniqueOrThrow({ where: { id: stages.find((stage) => stage.stageKey === 'schedule')!.approvedVersionId! } })).content as unknown as Schedule;
    assert.equal(schedule.rules.cancelHours, 24);
    assert.deepEqual(schedule.services, [{ name: 'Маникюр', minutes: 60 }, { name: 'Педикюр', minutes: 90 }]);

    // The facts now live in the stages: the short path shows them and does not keep a second copy to edit.
    assert.equal((await quick.view(owner.id, projectId)).data.state, 'assembled');
    await assert.rejects(quick.save(owner.id, projectId, facts), /QUICK_START_IN_STAGES/);
    await journey.accept(owner.id, projectId, 'build', stages.find((stage) => stage.stageKey === 'build')!.currentVersionId!);
    const published = await new PublishingService(prisma!, billing).publish(owner.id, projectId, { slug: `quick-${Date.now()}`, confirm: true });
    assert.equal(published.data.publication?.status, 'live');
  });

  it('keeps what the owner has already done in a stage', { skip }, async () => {
    const { owner, projectId, quick, journey } = await setup();
    await quick.save(owner.id, projectId, facts);
    await journey.saveDraft(owner.id, projectId, 'story', { content: { name: 'Моё имя', essence: 'Суть', audience: 'Все', problem: 'Задача', story: null, materials: null }, baseVersionId: null });
    assert.equal((await quick.view(owner.id, projectId)).data.state, 'in_stages');
    const result = await quick.assemble(owner.id, projectId);
    assert.equal(result.data.stopped, null, JSON.stringify(result.data));
    const story = await prisma!.projectStage.findFirstOrThrow({ where: { projectId, stageKey: 'story' } });
    const version = await prisma!.stageArtifactVersion.findUniqueOrThrow({ where: { id: story.approvedVersionId! } });
    assert.equal((version.content as { name: string }).name, 'Моё имя');
  });

  it('is only for booking sites and their own people', { skip }, async () => {
    const landing = await setup('landing');
    await assert.rejects(landing.quick.view(landing.owner.id, landing.projectId), /QUICK_START_NOT_AVAILABLE/);
    const stranger = await setup();
    await assert.rejects(stranger.quick.view(landing.owner.id, stranger.projectId), /PROJECT_NOT_FOUND/);
  });
});
