import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';
import { PrismaService } from '../database/prisma.service.js';
import { MonitoringService } from './monitoring.service.js';
import type { LiveCheck } from './live-check.js';

/** Runs against the database from DATABASE_URL (use a development database); skipped when it is not reachable. Removes only what it created. */
describe('site monitoring (database)', async () => {
  let prisma: PrismaService | null = null;
  try {
    prisma = new PrismaService();
    await prisma.$queryRaw`SELECT monitor_status FROM site_publications LIMIT 1`;
  } catch {
    prisma = null;
  }
  const skip = prisma ? false : 'database not available';
  const users: string[] = [];
  after(async () => {
    if (!prisma) return;
    await prisma.project.deleteMany({ where: { ownerUserId: { in: users } } });
    await prisma.workspace.deleteMany({ where: { ownerUserId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  it('tells the owner once when the site goes down and once when it is back, and sends the weekly report once', { skip }, async () => {
    const mails: Array<{ to: string; subject: string; html: string }> = [];
    const mailServer = createServer((request, response) => {
      let raw = '';
      request.on('data', (chunk) => { raw += chunk; });
      request.on('end', () => { const body = JSON.parse(raw); mails.push({ to: body.to[0].email, subject: body.subject, html: body.htmlContent }); response.writeHead(201).end('{}'); });
    });
    await new Promise<void>((resolve) => mailServer.listen(0, '127.0.0.1', resolve));
    const saved = { ...process.env };
    Object.assign(process.env, { EMAIL_FROM: 'BuildPath <noreply@test.local>', BREVO_API_KEY: 'test', BREVO_API_URL: `http://127.0.0.1:${(mailServer.address() as { port: number }).port}`, SITES_STATS_TIMEZONE: 'Asia/Almaty' });
    try {
      const email = `owner-${randomUUID()}@test.local`;
      const owner = await prisma!.user.create({ data: { email, emailNormalized: email, passwordHash: 'x', emailVerifiedAt: new Date(), locale: 'ru' } });
      users.push(owner.id);
      const workspace = await prisma!.workspace.create({ data: { ownerUserId: owner.id, name: 'W' } });
      const project = await prisma!.project.create({ data: { workspaceId: workspace.id, ownerUserId: owner.id, name: 'Торты', startMode: 'build', status: 'live' } });
      await prisma!.projectMember.create({ data: { projectId: project.id, userId: owner.id, role: 'owner' } });
      const site = await prisma!.sitePublication.create({ data: { projectId: project.id, slug: `t-${randomUUID().slice(0, 8)}`, status: 'live', buildVersionId: randomUUID(), publishedAt: new Date(), publishedByUserId: owner.id } });

      const monitoring = new MonitoringService(prisma!);
      let answer = { ok: true, status: 200 as number | null, ms: 50, error: null as string | null };
      const seen: Array<[string, boolean]> = [];
      monitoring.probe = async (url, trusted) => { seen.push([url, trusted]); return answer; };
      const only = async (now: Date) => {
        // Other live sites in a shared development database are checked too; count only this one.
        await monitoring.checkAll(now);
        return prisma!.sitePublication.findUniqueOrThrow({ where: { id: site.id } });
      };
      const t0 = new Date('2026-11-12T10:00:00Z');
      const minutes = (count: number) => new Date(t0.getTime() + count * 60_000);
      assert.equal((await only(t0)).monitorStatus, 'up');
      assert.ok(seen.some(([url, trusted]) => url.includes(site.slug) && trusted));

      answer = { ok: false, status: null, ms: 10_000, error: 'TIMEOUT' };
      assert.equal((await only(minutes(10))).monitorStatus, 'up'); // one failure is not an outage
      const down = await only(minutes(20));
      assert.equal(down.monitorStatus, 'down');
      assert.equal(down.monitorDownSince?.toISOString(), minutes(10).toISOString());
      await only(minutes(30));
      const mine = () => mails.filter((mail) => mail.to === email);
      assert.equal(mine().length, 1);
      assert.match(mine()[0]!.subject, /не открывается/);
      assert.match(mine()[0]!.html, /не ответил за 10 секунд/);

      answer = { ok: true, status: 200, ms: 60, error: null };
      assert.equal((await only(minutes(90))).monitorStatus, 'up');
      assert.equal(mine().length, 2);
      assert.match(mine()[1]!.html, /1 ч 20 мин/);
      const incidents = await prisma!.siteIncident.findMany({ where: { publicationId: site.id } });
      assert.equal(incidents.length, 1);
      assert.equal(incidents[0]!.cause, 'TIMEOUT');
      assert.equal(incidents[0]!.endedAt?.toISOString(), minutes(90).toISOString());

      const status = (await monitoring.status(owner.id, project.id, minutes(100))).data!;
      assert.equal(status.status, 'up');
      assert.equal(status.incidents.length, 1);
      // An outage is shown for 30 days after it ended, the last moment included.
      const month = 30 * 24 * 60;
      assert.equal((await monitoring.status(owner.id, project.id, minutes(90 + month))).data!.incidents.length, 1);
      assert.equal((await monitoring.status(owner.id, project.id, minutes(91 + month))).data!.incidents.length, 0);

      // Weekly report: the first Monday only marks the week; the next one sends; a second run that week sends nothing.
      const monday = new Date('2026-11-16T05:00:00Z'); // 10:00 in Almaty
      await prisma!.siteVisitCount.create({ data: { projectId: project.id, day: new Date('2026-11-12T00:00:00Z'), path: '/', source: 'direct', views: 42 } });
      await monitoring.sendWeeklyReports(new Date('2026-11-12T05:00:00Z')); // Thursday right after launch
      assert.equal(mine().length, 2);
      await monitoring.sendWeeklyReports(monday);
      assert.equal(mine().length, 3);
      assert.match(mine()[2]!.html, /Просмотров страниц: 42/);
      assert.match(mine()[2]!.html, /не открывался 1 раз, всего около 1 ч 20 мин/);
      await monitoring.sendWeeklyReports(new Date('2026-11-16T07:00:00Z'));
      assert.equal(mine().length, 3);

      // The owner can switch the report off.
      assert.equal((await monitoring.setWeeklyReport(owner.id, project.id, false)).data!.weeklyReport, false);
      await prisma!.sitePublication.update({ where: { id: site.id }, data: { weeklyReportWeek: '2026-11-09' } });
      await monitoring.sendWeeklyReports(new Date('2026-11-23T05:00:00Z'));
      assert.equal(mine().length, 3);
    } finally {
      process.env = saved;
      mailServer.close();
    }
  });

  it('checks the address once a day and writes only when something that was fine broke', { skip }, async () => {
    const notes: string[] = [];
    const tgServer = createServer((request, response) => { let raw = ''; request.on('data', (c) => { raw += c; }); request.on('end', () => { if (request.url?.endsWith('/sendMessage')) notes.push(JSON.parse(raw).text); response.writeHead(200).end('{"ok":true}'); }); });
    await new Promise<void>((resolve) => tgServer.listen(0, '127.0.0.1', resolve));
    const saved = { ...process.env };
    Object.assign(process.env, { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_BOT_USERNAME: 'b', TELEGRAM_API_BASE_URL: `http://127.0.0.1:${(tgServer.address() as { port: number }).port}` });
    delete process.env.RESEND_API_KEY; delete process.env.BREVO_API_KEY;
    try {
      const email = `daily-${randomUUID()}@test.local`;
      const owner = await prisma!.user.create({ data: { email, emailNormalized: email, passwordHash: 'x', emailVerifiedAt: new Date(), locale: 'ru' } });
      users.push(owner.id);
      const workspace = await prisma!.workspace.create({ data: { ownerUserId: owner.id, name: 'W' } });
      const project = await prisma!.project.create({ data: { workspaceId: workspace.id, ownerUserId: owner.id, name: 'Цветы', startMode: 'build', status: 'live' } });
      await prisma!.projectMember.create({ data: { projectId: project.id, userId: owner.id, role: 'owner' } });
      const site = await prisma!.sitePublication.create({ data: { projectId: project.id, slug: `d-${randomUUID().slice(0, 8)}`, status: 'live', buildVersionId: randomUUID(), publishedAt: new Date(), publishedByUserId: owner.id } });
      const monitoring = new MonitoringService(prisma!);
      const result = (certificate: 'passed' | 'failed'): LiveCheck => ({ url: 'https://x/', checkedAt: new Date().toISOString(), reachable: true, error: null, ms: 10, items: [{ id: 'https', status: 'passed', detail: null }, { id: 'certificate', status: certificate, detail: certificate === 'passed' ? '60' : '9' }] });
      let next = result('passed');
      monitoring.inspect = async () => next;
      const t0 = new Date('2026-11-20T03:00:00Z');
      const only = async (at: Date) => { await monitoring.dailyLiveChecks(at, 500, [site.id]); return prisma!.sitePublication.findUniqueOrThrow({ where: { id: site.id } }); };
      assert.ok((await only(t0)).liveCheckedAt);
      next = result('failed');
      await only(new Date(t0.getTime() + 3600_000)); // not due yet: still yesterday's result
      assert.equal(((await prisma!.sitePublication.findUniqueOrThrow({ where: { id: site.id } })).liveCheck as LiveCheck).items[1]!.status, 'passed');
      const day = await monitoring.dailyLiveChecks(new Date(t0.getTime() + 25 * 3600_000), 500, [site.id]);
      assert.deepEqual(day, { checked: 1, alerts: 1 });
      await monitoring.dailyLiveChecks(new Date(t0.getTime() + 50 * 3600_000), 500, [site.id]); // still failing: no second message
      await new Promise((resolve) => setTimeout(resolve, 200));
      const mine = await prisma!.projectEvent.count({ where: { projectId: project.id } });
      assert.equal(mine, 0);
      assert.equal(((await prisma!.sitePublication.findUniqueOrThrow({ where: { id: site.id } })).liveCheck as LiveCheck).items[1]!.status, 'failed');
    } finally {
      process.env = saved;
      tgServer.close();
    }
  });
});

/** After launch: an application is watched by the platform, or by the owner's agent inside a closed network. */
describe('application monitoring (database)', async () => {
  let prisma: PrismaService | null = null;
  try { prisma = new PrismaService(); await prisma.$queryRaw`SELECT monitor_status FROM app_deployments LIMIT 1`; } catch { prisma = null; }
  const skip = prisma ? false : 'database not available';
  const users: string[] = [];
  after(async () => {
    if (!prisma) return;
    await prisma.project.deleteMany({ where: { ownerUserId: { in: users } } });
    await prisma.workspace.deleteMany({ where: { ownerUserId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  const launched = async (name: string, via: 'platform' | 'network_agent', launch: 'approved' | 'in_progress' = 'approved') => {
    const email = `app-mon-${randomUUID()}@test.local`;
    const owner = await prisma!.user.create({ data: { email, emailNormalized: email, passwordHash: 'x', emailVerifiedAt: new Date(), locale: 'ru' } });
    users.push(owner.id);
    const workspace = await prisma!.workspace.create({ data: { ownerUserId: owner.id, name: 'W' } });
    const project = await prisma!.project.create({ data: { workspaceId: workspace.id, ownerUserId: owner.id, name, startMode: 'build', status: 'active', projectType: 'web_app' } });
    await prisma!.projectStage.create({ data: { projectId: project.id, stageKey: 'launch', position: 12, status: launch, definitionVersion: '1.0.0' } });
    await prisma!.appDeployment.create({ data: { projectId: project.id, url: `https://${name}.example.com`, ok: true, status: 200, checkedAt: new Date(), checkedByUserId: owner.id, checkedVia: via } });
    return project;
  };

  it('watches a launched application: down after two failed checks, one incident, back when it answers', { skip }, async () => {
    const project = await launched('crm', 'platform');
    const notLaunched = await launched('draft', 'platform', 'in_progress');
    const monitoring = new MonitoringService(prisma!);
    let answer = { ok: true, status: 200 as number | null, database: 'postgres' as string | null, error: null as string | null, ms: 40 };
    const asked: string[] = [];
    monitoring.health = async (origin) => { asked.push(origin); return answer; };
    const state = () => prisma!.appDeployment.findUniqueOrThrow({ where: { projectId: project.id } });
    const t0 = new Date('2026-11-26T10:00:00Z');
    const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);

    await monitoring.checkApps(t0);
    assert.ok(asked.includes('https://crm.example.com'));
    assert.ok(!asked.includes('https://draft.example.com'), 'an application not launched yet is not watched');
    assert.equal((await state()).monitorStatus, 'up');

    answer = { ok: false, status: 502, database: null, error: 'HTTP_502', ms: 30 };
    await monitoring.checkApps(at(10));
    assert.equal((await state()).monitorStatus, 'up'); // one failure is not enough
    await monitoring.checkApps(at(20));
    const down = await state();
    assert.equal(down.monitorStatus, 'down');
    assert.equal(down.monitorLastError, 'HTTP_502');
    await monitoring.checkApps(at(30));
    const incidents = await prisma!.appIncident.findMany({ where: { projectId: project.id } });
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]!.startedAt.toISOString(), at(10).toISOString());
    assert.equal(await prisma!.projectEvent.count({ where: { projectId: project.id, type: 'app_down' } }), 1);

    answer = { ok: true, status: 200, database: 'postgres', error: null, ms: 40 };
    await monitoring.checkApps(at(40));
    assert.equal((await state()).monitorStatus, 'up');
    assert.ok((await prisma!.appIncident.findFirstOrThrow({ where: { projectId: project.id } })).endedAt);
    assert.equal(await prisma!.projectEvent.count({ where: { projectId: project.id, type: 'app_recovered' } }), 1);
    void notLaunched;
  });

  it('takes the results the agent sends from inside a closed network, not the platform\'s', { skip }, async () => {
    const { NetworkAgentService } = await import('../network-agent/network-agent.service.js');
    const { JourneyCore } = await import('../journey/journey-core.js');
    const { BillingService } = await import('../billing/billing.service.js');
    const { newAgentKey } = await import('../network-agent/network-agent.js');
    const project = await launched('inner', 'network_agent');
    const key = newAgentKey();
    const owner = (await prisma!.project.findUniqueOrThrow({ where: { id: project.id } })).ownerUserId;
    await prisma!.networkAgent.create({ data: { projectId: project.id, name: 'A', tokenHash: key.hash, tokenHint: key.hint, expiresAt: new Date(Date.now() + 86_400_000), createdById: owner, version: '1.1.0' } });
    const agents = new NetworkAgentService(prisma!, new JourneyCore(prisma!, new BillingService(prisma!)));
    const monitoring = new MonitoringService(prisma!);
    const asked: string[] = [];
    monitoring.health = async (origin) => { asked.push(origin); return { ok: false, status: null, database: null, error: 'NOT_PUBLIC', ms: 1 }; };
    await monitoring.checkApps(new Date());
    assert.ok(!asked.includes('https://inner.example.com'), 'the platform does not ask an address inside a closed network');

    const send = (body: unknown) => agents.monitor(`Bearer ${key.token}`, '127.0.0.1', body);
    assert.equal((await send({ ok: false, status: null, ms: 60000, error: 'APP_TIMEOUT' })).recorded, true);
    // Within a few minutes another result changes nothing.
    assert.equal((await send({ ok: false, status: null, ms: 60000, error: 'APP_TIMEOUT' })).recorded, false);
    await prisma!.appDeployment.update({ where: { projectId: project.id }, data: { monitorCheckedAt: new Date(Date.now() - 10 * 60_000) } });
    assert.equal((await send({ ok: false, status: null, ms: 60000, error: 'APP_TIMEOUT' })).alert, 'down');
    const view = await (await import('./app-monitor.js')).appMonitoringView(prisma!, project.id);
    assert.equal(view.watched && view.status, 'down');
    assert.equal(view.watched && view.via, 'network_agent');
    assert.equal(view.watched && view.agent?.reports, true);
  });
});
