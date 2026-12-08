import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { PrismaService } from '../database/prisma.service.js';
import { BillingService } from './billing.service.js';

/** Runs against the database from DATABASE_URL (use a development database); skipped when it is not reachable. Restores AI prices it changes. */
describe('project AI spending cap (database)', async () => {
  let prisma: PrismaService | null = null;
  try {
    prisma = new PrismaService();
    await prisma.$queryRaw`SELECT ai_spend_limit_tiyn FROM projects LIMIT 1`;
  } catch {
    prisma = null;
  }
  const skip = prisma ? false : 'database not available';
  const billing = prisma ? new BillingService(prisma) : null;
  let ownerId = '';
  let previousPricing: Awaited<ReturnType<PrismaService['aiPricing']['findUnique']>> = null;

  after(async () => {
    if (!prisma) return;
    if (ownerId) {
      await prisma.project.deleteMany({ where: { ownerUserId: ownerId } });
      await prisma.workspace.deleteMany({ where: { ownerUserId: ownerId } });
      await prisma.user.deleteMany({ where: { id: ownerId } });
    }
    if (previousPricing) await prisma.aiPricing.update({ where: { id: 1 }, data: { inputPerMillionTiyn: previousPricing.inputPerMillionTiyn, outputPerMillionTiyn: previousPricing.outputPerMillionTiyn, billingMode: previousPricing.billingMode, prepaidSince: previousPricing.prepaidSince } });
    else await prisma.aiPricing.deleteMany({ where: { id: 1 } });
    await prisma.$disconnect();
  });

  it('lets a request start while a typical one fits, refuses it after, and allows again without a cap', { skip }, async () => {
    previousPricing = await prisma!.aiPricing.findUnique({ where: { id: 1 } });
    // 1 500 ₸ and 6 000 ₸ per million tokens: a typical request (4 000 in, 1 500 out) costs 15 ₸.
    const pricing = { inputPerMillionTiyn: 150_000, outputPerMillionTiyn: 600_000, billingMode: 'off' };
    await prisma!.aiPricing.upsert({ where: { id: 1 }, create: { id: 1, ...pricing }, update: pricing });

    const email = `cap-${randomUUID()}@test.local`;
    ownerId = (await prisma!.user.create({ data: { email, emailNormalized: email, passwordHash: 'x', emailVerifiedAt: new Date() } })).id;
    const workspace = await prisma!.workspace.create({ data: { ownerUserId: ownerId, name: 'W' } });
    const project = await prisma!.project.create({ data: { workspaceId: workspace.id, ownerUserId: ownerId, name: 'Лимит', startMode: 'build', aiSpendLimitTiyn: 10_000 } });
    const stage = await prisma!.projectStage.create({ data: { projectId: project.id, stageKey: 'content', definitionVersion: '1', position: 1, status: 'in_progress' } });
    const run = (costTiyn: number) => prisma!.generationRun.create({ data: { projectId: project.id, stageId: stage.id, requestedByUserId: ownerId, provider: 'openai', playbookVersion: '1', status: 'succeeded', durationMs: 1, costTiyn } });

    await run(8_000); // 80 of 100 ₸: 80 + 15 still fits
    const hold = await billing!.reserveAi(project.id);
    await billing!.releaseAi(hold);

    await run(1_000); // 90 + 15 > 100
    await assert.rejects(billing!.reserveAi(project.id), (error: unknown) => (error as { response?: { message?: string } }).response?.message === 'PROJECT_SPEND_LIMIT');

    await prisma!.project.update({ where: { id: project.id }, data: { aiSpendLimitTiyn: null } });
    await billing!.releaseAi(await billing!.reserveAi(project.id));
  });
  it('a long run gets a budget from the balance and the cap, sets the money aside, and does not block stage requests', { skip }, async () => {
    const code = (expected: string) => (error: unknown) => (error as { response?: { message?: string } }).response?.message === expected;
    // Prepaid billing from an hour ago: a typical request costs 15 ₸ (1 500 tiyn).
    const prepaid = { inputPerMillionTiyn: 150_000, outputPerMillionTiyn: 600_000, billingMode: 'prepaid', prepaidSince: new Date(Date.now() - 3_600_000) };
    await prisma!.aiPricing.upsert({ where: { id: 1 }, create: { id: 1, ...prepaid }, update: prepaid });
    const workspace = await prisma!.workspace.create({ data: { ownerUserId: ownerId, name: 'W2' } });
    const project = await prisma!.project.create({ data: { workspaceId: workspace.id, ownerUserId: ownerId, name: 'Агент', startMode: 'build' } });
    await prisma!.projectTopUp.create({ data: { projectId: project.id, userId: ownerId, amountTiyn: 10_000, provider: 'mock', status: 'paid', paidAt: new Date() } });

    // The run's own cap is the tightest bound: 50 ₸ of 100 ₸ are set aside, the rest stays for stage requests.
    const capped = await billing!.holdForRun(project.id, { capTiyn: 5_000, durationMs: 60_000 });
    assert.equal(capped.budgetTiyn, 5_000);
    const stageHold = await billing!.reserveAi(project.id);
    await billing!.releaseAi(stageHold);
    // A second run gets only what is left: the balance, not its own larger cap.
    const second = await billing!.holdForRun(project.id, { capTiyn: 50_000, durationMs: 60_000 });
    assert.equal(second.budgetTiyn, 5_000);
    // Nothing left: neither a stage request nor another run starts.
    await assert.rejects(billing!.reserveAi(project.id), code('PROJECT_BALANCE_LOW'));
    await assert.rejects(billing!.holdForRun(project.id, { capTiyn: 50_000, durationMs: 60_000 }), code('PROJECT_BALANCE_LOW'));
    await billing!.releaseAi(capped.holdId!);
    await billing!.releaseAi(second.holdId!);

    // Without prepaid billing the owner's cap bounds the run, and money a run may still spend counts toward the cap.
    const counted = { ...prepaid, billingMode: 'off' };
    await prisma!.aiPricing.update({ where: { id: 1 }, data: counted });
    await prisma!.project.update({ where: { id: project.id }, data: { aiSpendLimitTiyn: 4_000 } });
    const bounded = await billing!.holdForRun(project.id, { capTiyn: 50_000, durationMs: 60_000 });
    assert.equal(bounded.budgetTiyn, 4_000);
    await assert.rejects(billing!.reserveAi(project.id), code('PROJECT_SPEND_LIMIT'));
    await billing!.releaseAi(bounded.holdId!);
    await billing!.releaseAi(await billing!.reserveAi(project.id));
    // A cap that does not hold one typical request refuses the run before it spends anything.
    await prisma!.project.update({ where: { id: project.id }, data: { aiSpendLimitTiyn: 1_000 } });
    await assert.rejects(billing!.holdForRun(project.id, { capTiyn: 50_000, durationMs: 60_000 }), code('PROJECT_SPEND_LIMIT'));
  });
});
