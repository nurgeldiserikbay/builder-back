import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { assertBrowserGate } from '../quality/browser-gate.js';
import { PrismaService } from '../database/prisma.service.js';
import type { SiteArtifact } from '../journey/artifacts.js';
import { emailConfig, sendEmail } from '../notifications/email.js';
import { cancelEmail } from '../notifications/booking-reminders.js';
import { contentLocale, runWithLocale } from '../i18n/i18n.js';
import { sendTestLead, type ChannelStatus } from '../notifications/lead-notifier.js';
import { launchReadiness } from './readiness.js';
import { projectTypes, knownStagesOf, type StageKey, definitionOf, isStageKey } from '../journey/catalog.js';
import type { Brief, Offer } from '../journey/artifacts.js';
import type { BusinessProcess } from '../journey/process.js';
import type { AppFeatures } from '../journey/webapp.js';

import { telegramConfig } from '../notifications/telegram.js';
import { sitesConfig, slugProblem, suggestSlug } from './slug.js';
import { BillingService } from '../billing/billing.service.js';
import { Resolver } from 'node:dns/promises';
import { domainToUnicode } from 'node:url';
import { domainProblem, domainTarget, isApex, isKzZone, normalizeDomain, pointsHere, recordsFor } from './domain.js';

/** Resolvers for the DNS check; SITES_DNS_SERVERS lets operators use public resolvers instead of the host's cache. */
function dnsResolver() {
  const resolver = new Resolver({ timeout: 4000, tries: 2 });
  const servers = (process.env.SITES_DNS_SERVERS ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  if (servers.length) resolver.setServers(servers);
  return resolver;
}

const manageRoles = new Set(['owner', 'manager']);

function domainToUnicodeSafe(name: string): string {
  try { return domainToUnicode(name) || name; } catch { return name; }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

@Injectable()
export class PublishingService {
  constructor(private readonly prisma: PrismaService, private readonly billing: BillingService) {}

  private async load(userId: string, projectId: string, manage: boolean) {
    if (!isUuid(projectId)) throw new NotFoundException('PROJECT_NOT_FOUND');
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, members: { some: { userId, status: 'active' } } },
      select: {
        id: true, name: true, status: true, ownerUserId: true,
        members: { where: { userId, status: 'active' }, select: { role: true } },
        stages: { where: { stageKey: 'build' }, select: { status: true, approvedVersionId: true } },
        publication: true,
        owner: { select: { email: true, externalIdentities: { where: { provider: 'telegram' }, select: { username: true } } } },
      },
    });
    if (!project) throw new NotFoundException('PROJECT_NOT_FOUND');
    const role = project.members[0]?.role ?? 'viewer';
    if (manage && !manageRoles.has(role)) throw new ForbiddenException('PUBLICATION_FORBIDDEN');
    return { project, role };
  }

  private async acceptedBuild(project: { stages: Array<{ status: string; approvedVersionId: string | null }> }) {
    const stage = project.stages[0];
    if (!stage || stage.status !== 'approved' || !stage.approvedVersionId) return null;
    const version = await this.prisma.stageArtifactVersion.findUnique({ where: { id: stage.approvedVersionId }, select: { id: true, versionNumber: true, content: true } });
    if (!version) return null;
    const site = version.content as unknown as SiteArtifact;
    return { versionId: version.id, versionNumber: version.versionNumber, hasForm: Boolean(site.meta?.hasForm), businessName: site.meta?.businessName ?? null, quality: site.quality ?? null };
  }

  async status(userId: string, projectId: string) {
    const { project, role } = await this.load(userId, projectId, false);
    const build = await this.acceptedBuild(project);
    const config = sitesConfig();
    const publication = project.publication;
    const publishedVersion = publication ? await this.prisma.stageArtifactVersion.findUnique({ where: { id: publication.buildVersionId }, select: { versionNumber: true } }) : null;
    const leads = await this.prisma.siteLead.count({ where: { projectId } });
    const telegram = telegramConfig();
    return {
      data: {
        publication: publication ? {
          slug: publication.slug, url: config.urlFor(publication.slug), status: publication.status, publishedAt: publication.publishedAt,
          unpublishedAt: publication.unpublishedAt, publishedVersionNumber: publishedVersion?.versionNumber ?? null,
          notifyTelegram: publication.notifyTelegram, notifyEmail: publication.notifyEmail, formQuestion: publication.formQuestion,
          domain: this.domainView(publication),
        } : null,
        domainsAvailable: Boolean(domainTarget()),
        acceptedBuild: build ? {
          versionId: build.versionId, versionNumber: build.versionNumber, hasForm: build.hasForm,
          quality: build.quality ? { status: build.quality.status, summary: build.quality.summary, categories: build.quality.categories, profile: build.quality.profile } : null,
        } : null,
        outdated: Boolean(publication && publication.status === 'live' && build && build.versionId !== publication.buildVersionId),
        // The live site shows an older build than the accepted one because the owner put it back.
        rolledBack: Boolean(publication && publication.status === 'live' && build && publishedVersion && publishedVersion.versionNumber < build.versionNumber),
        canManage: manageRoles.has(role) && project.status !== 'archived',
        suggestedSlug: publication?.slug ?? suggestSlug(build?.businessName ?? project.name),
        baseDomain: config.baseDomain,
        urlTemplate: config.urlTemplate,
        channels: {
          telegram: { configured: Boolean(telegram), linked: project.owner.externalIdentities.length > 0, username: project.owner.externalIdentities[0]?.username ?? null, botUsername: telegram?.botUsername ?? null },
          email: { configured: Boolean(emailConfig()), address: project.owner.email },
        },
        leadsCount: leads,
      },
    };
  }

  async checkSlug(userId: string, projectId: string, slug: string) {
    await this.load(userId, projectId, false);
    const problem = slugProblem(slug);
    if (problem) return { data: { slug, available: false, reason: problem, url: null } };
    const taken = await this.prisma.sitePublication.findFirst({ where: { slug, projectId: { not: projectId } }, select: { id: true } });
    return { data: { slug, available: !taken, reason: taken ? 'Этот адрес уже занят другим сайтом.' : null, url: sitesConfig().urlFor(slug) } };
  }

  async publish(userId: string, projectId: string, input: { slug: string; confirm: boolean }) {
    const { project } = await this.load(userId, projectId, true);
    if (!input.confirm) throw new BadRequestException('PUBLISH_CONFIRMATION_REQUIRED');
    if (!['active', 'live'].includes(project.status)) throw new ConflictException('PROJECT_NOT_ACTIVE');
    const build = await this.acceptedBuild(project);
    if (!build) throw new ConflictException('BUILD_NOT_ACCEPTED');
    // The release gate: a build without a passed quality report does not go live (an earlier published build can still be put back).
    if (!build.quality) throw new ConflictException('BUILD_NOT_QUALITY_CHECKED');
    if (build.quality.status !== 'passed') throw new UnprocessableEntityException('QUALITY_GATE_FAILED');
    await assertBrowserGate(this.prisma, build.versionId, build.quality.browserRule);
    const problem = slugProblem(input.slug);
    if (problem) throw new BadRequestException('INVALID_SLUG');
    await this.billing.assertCanPublish(projectId);
    // A product version: which accepted version of every stage went live, to show what changed between versions.
    const stages = await this.stageSnapshot(projectId);
    const now = new Date();
    try {
      await this.prisma.$transaction(async (tx) => {
        const taken = await tx.sitePublication.findFirst({ where: { slug: input.slug, projectId: { not: projectId } }, select: { id: true } });
        if (taken) throw new ConflictException('SLUG_TAKEN');
        await tx.sitePublication.upsert({
          where: { projectId },
          create: { projectId, slug: input.slug, status: 'live', buildVersionId: build.versionId, publishedAt: now, publishedByUserId: userId },
          update: { slug: input.slug, status: 'live', buildVersionId: build.versionId, publishedAt: now, publishedByUserId: userId, unpublishedAt: null },
        });
        await tx.project.update({ where: { id: projectId }, data: { status: 'live' } });
        await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'site_published', stageKey: 'build', details: { slug: input.slug, buildVersion: build.versionNumber, previousSlug: project.publication?.slug ?? null, stages } } });
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') throw new ConflictException('SLUG_TAKEN');
      throw error;
    }
    return this.status(userId, projectId);
  }

  /** Accepted version numbers of every stage, as of now. */
  private async stageSnapshot(projectId: string): Promise<Record<string, number>> {
    const rows = await this.prisma.projectStage.findMany({ where: { projectId, approvedVersionId: { not: null } }, select: { stageKey: true, approvedVersionId: true } });
    const versions = await this.prisma.stageArtifactVersion.findMany({ where: { id: { in: rows.map((row) => row.approvedVersionId!) } }, select: { id: true, versionNumber: true } });
    const number = new Map(versions.map((version) => [version.id, version.versionNumber]));
    return Object.fromEntries(rows.filter((row) => number.has(row.approvedVersionId!)).map((row) => [row.stageKey, number.get(row.approvedVersionId!)!]));
  }

  /** «Готов ли бизнес принимать клиентов?» — the build gate plus advice, from the accepted stages and the notification channels. */
  async readiness(userId: string, projectId: string) {
    const { project } = await this.load(userId, projectId, false);
    const full = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { projectType: true, stages: { orderBy: { position: 'asc' }, select: { stageKey: true, approvedVersionId: true } } } });
    const wanted = full.stages.filter((stage) => ['goal', 'process', 'features', 'offer'].includes(stage.stageKey) && stage.approvedVersionId);
    const contents = await this.prisma.stageArtifactVersion.findMany({ where: { id: { in: wanted.map((stage) => stage.approvedVersionId!) } }, select: { id: true, content: true } });
    const accepted = <T>(key: string) => (contents.find((version) => version.id === full.stages.find((stage) => stage.stageKey === key)?.approvedVersionId)?.content as T | undefined) ?? null;
    const build = await this.acceptedBuild(project);
    const telegram = telegramConfig();
    const lastTest = await this.prisma.projectEvent.findFirst({ where: { projectId, type: 'test_lead_sent' }, orderBy: { createdAt: 'desc' }, select: { details: true, createdAt: true } });
    const type = full.projectType ?? '';
    const route = type in projectTypes ? knownStagesOf(projectTypes[type as keyof typeof projectTypes]).filter((key) => full.stages.some((stage) => stage.stageKey === key)) : full.stages.map((stage) => stage.stageKey);
    const result = launchReadiness({
      projectType: type, route,
      build: { accepted: Boolean(build), qualityPassed: build?.quality?.status === 'passed' },
      brief: accepted<Brief>('goal'), process: accepted<BusinessProcess>('process'), spec: accepted<AppFeatures>('features'), offer: accepted<Offer>('offer'),
      channels: { telegram: !telegram ? 'not_configured' : project.owner.externalIdentities.length ? 'linked' : 'not_linked', email: Boolean(emailConfig()) && (project.publication?.notifyEmail ?? true) },
      lastTest: lastTest ? (lastTest.details as { telegram: ChannelStatus; email: ChannelStatus }) : null,
    });
    return { data: { ...result, lastTestAt: lastTest?.createdAt ?? null } };
  }

  /** Sends the owner a test request through the real channels; one a minute per project. */
  async testLead(userId: string, projectId: string) {
    await this.load(userId, projectId, true);
    const recent = await this.prisma.projectEvent.findFirst({ where: { projectId, type: 'test_lead_sent', createdAt: { gt: new Date(Date.now() - 60_000) } }, select: { id: true } });
    if (recent) throw new HttpException('TEST_LEAD_TOO_OFTEN', HttpStatus.TOO_MANY_REQUESTS);
    const result = await sendTestLead(this.prisma, projectId);
    await this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'test_lead_sent', details: result } });
    return this.readiness(userId, projectId);
  }

  /**
   * Builds that have been on the live site, newest first, so the owner can put one of them back. A build is in the
   * list only if it was published (or rolled back to) before — not every build ever made.
   */
  async history(userId: string, projectId: string) {
    const { project, role } = await this.load(userId, projectId, false);
    const events = await this.prisma.projectEvent.findMany({
      where: { projectId, type: { in: ['site_published', 'site_rolled_back'] } }, orderBy: { createdAt: 'desc' }, take: 100,
      select: { type: true, createdAt: true, details: true },
    });
    const numbers = new Map<number, Date>();
    for (const event of events) {
      const details = event.details as { buildVersion?: number; toVersion?: number } | null;
      const number = event.type === 'site_rolled_back' ? details?.toVersion : details?.buildVersion;
      if (typeof number === 'number' && !numbers.has(number)) numbers.set(number, event.createdAt);
    }
    const stage = await this.prisma.projectStage.findFirst({ where: { projectId, stageKey: 'build' }, select: { id: true, approvedVersionId: true } });
    const versions = stage && numbers.size ? await this.prisma.stageArtifactVersion.findMany({
      where: { stageId: stage.id, versionNumber: { in: [...numbers.keys()] } }, orderBy: { versionNumber: 'desc' }, take: 10,
      select: { id: true, versionNumber: true, createdAt: true },
    }) : [];
    const live = project.publication?.status === 'live' ? project.publication.buildVersionId : null;
    // Product versions: each build in the order it first went live; its stages come from that publication.
    const firstPublished = [...events].reverse().filter((event) => event.type === 'site_published');
    const product = new Map<number, { number: number; stages: Record<string, number> | null }>();
    for (const event of firstPublished) {
      const details = event.details as { buildVersion?: number; stages?: Record<string, number> } | null;
      if (typeof details?.buildVersion === 'number' && !product.has(details.buildVersion)) product.set(details.buildVersion, { number: product.size + 1, stages: details.stages ?? null });
    }
    const byNumber = new Map([...product.values()].map((item) => [item.number, item]));
    const titled = (key: string) => (isStageKey(key) ? definitionOf(key).title : key);
    return {
      data: {
        canRollback: manageRoles.has(role) && Boolean(live),
        versions: versions.map((version) => {
          const own = product.get(version.versionNumber) ?? null;
          const previous = own ? byNumber.get(own.number - 1) ?? null : null;
          // What changed against the previous product version: stages whose accepted version differs.
          const changes = own?.stages && previous?.stages
            ? Object.keys({ ...previous.stages, ...own.stages }).filter((key) => previous.stages![key] !== own.stages![key]).map((key) => ({ key, title: titled(key), from: previous.stages![key] ?? null, to: own.stages![key] ?? null }))
            : null;
          return {
            versionId: version.id, versionNumber: version.versionNumber, builtAt: version.createdAt, lastPublishedAt: numbers.get(version.versionNumber) ?? null,
            live: version.id === live, accepted: version.id === stage?.approvedVersionId,
            productVersion: own?.number ?? null,
            stages: own?.stages ? Object.entries(own.stages).map(([key, number]) => ({ key, title: titled(key), versionNumber: number })) : null,
            changes,
          };
        }),
      },
    };
  }

  /**
   * Put an earlier published build back on the live site. Only what visitors see changes: the stages and the accepted
   * build stay as they are, so «Обновить сайт» brings the newer build back. Visible within about two minutes
   * (the sites server and browsers keep pages for a short while).
   */
  async rollback(userId: string, projectId: string, input: { versionId: unknown; confirm: unknown }) {
    const { project } = await this.load(userId, projectId, true);
    if (input.confirm !== true) throw new BadRequestException('PUBLISH_CONFIRMATION_REQUIRED');
    if (!project.publication || project.publication.status !== 'live') throw new ConflictException('SITE_NOT_PUBLISHED');
    if (typeof input.versionId !== 'string' || !isUuid(input.versionId)) throw new BadRequestException('ROLLBACK_VERSION_INVALID');
    const history = (await this.history(userId, projectId)).data.versions;
    const target = history.find((version) => version.versionId === input.versionId);
    // Only a build that has been live before: it was checked and accepted when it went out.
    if (!target) throw new NotFoundException('ROLLBACK_VERSION_NOT_FOUND');
    if (target.live) throw new ConflictException('ROLLBACK_ALREADY_LIVE');
    const from = history.find((version) => version.live)?.versionNumber ?? null;
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.sitePublication.updateMany({ where: { projectId, status: 'live', buildVersionId: project.publication!.buildVersionId }, data: { buildVersionId: target.versionId, publishedAt: now, publishedByUserId: userId } });
      if (!updated.count) throw new ConflictException('PUBLICATION_CHANGED');
      await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'site_rolled_back', stageKey: 'build', details: { fromVersion: from, toVersion: target.versionNumber, slug: project.publication!.slug } } });
    });
    return this.status(userId, projectId);
  }

  async unpublish(userId: string, projectId: string) {
    const { project } = await this.load(userId, projectId, true);
    if (!project.publication || project.publication.status !== 'live') throw new ConflictException('SITE_NOT_PUBLISHED');
    await this.prisma.$transaction(async (tx) => {
      await tx.sitePublication.update({ where: { projectId }, data: { status: 'unpublished', unpublishedAt: new Date() } });
      if (project.status === 'live') await tx.project.update({ where: { id: projectId }, data: { status: 'active' } });
      await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'site_unpublished', details: { slug: project.publication!.slug } } });
    });
    return this.status(userId, projectId);
  }

  private domainView(publication: { customDomain: string | null; domainStatus: string | null; domainCheckedAt: Date | null; domainError: string | null }) {
    const target = domainTarget();
    if (!publication.customDomain) return null;
    const name = publication.customDomain;
    return {
      name, display: domainToUnicodeSafe(name), status: publication.domainStatus, checkedAt: publication.domainCheckedAt, error: publication.domainError,
      apex: isApex(name), url: publication.domainStatus === 'active' ? `https://${name}` : null,
      records: target ? recordsFor(name, target) : [],
    };
  }

  /** Saves the owner's domain as pending and returns the DNS record to create; nothing is served on it until the check passes. */
  async setDomain(userId: string, projectId: string, raw: string) {
    const { project } = await this.load(userId, projectId, true);
    if (!project.publication) throw new ConflictException('SITE_NOT_PUBLISHED');
    const target = domainTarget();
    if (!target) throw new ConflictException('DOMAINS_NOT_CONFIGURED');
    const domain = normalizeDomain(raw);
    const problem = domainProblem(domain, sitesConfig().baseDomain, target);
    if (problem) throw new BadRequestException(problem);
    if (isApex(domain!) && !target.ipv4.length) throw new BadRequestException('DOMAIN_APEX_UNSUPPORTED');
    if (project.publication.customDomain === domain) return this.status(userId, projectId);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.sitePublication.update({ where: { projectId }, data: { customDomain: domain, domainStatus: 'pending', domainCheckedAt: null, domainError: null } });
        await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'domain_set', details: { domain, previous: project.publication!.customDomain } } });
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') throw new ConflictException('DOMAIN_TAKEN');
      throw error;
    }
    return this.status(userId, projectId);
  }

  /** Looks the domain up in DNS; it becomes active only when it points at BuildPath. */
  async checkDomain(userId: string, projectId: string, resolver = dnsResolver()) {
    const { project } = await this.load(userId, projectId, true);
    const publication = project.publication;
    if (!publication?.customDomain) throw new ConflictException('DOMAIN_NOT_SET');
    const target = domainTarget();
    if (!target) throw new ConflictException('DOMAINS_NOT_CONFIGURED');
    if (isKzZone(publication.customDomain) && !target.hostedInKz) throw new BadRequestException('DOMAIN_KZ_NEEDS_KZ_HOSTING');
    if (publication.domainCheckedAt && Date.now() - publication.domainCheckedAt.getTime() < 10_000) throw new ConflictException('DOMAIN_CHECK_TOO_SOON');
    const result = await pointsHere(publication.customDomain, target, resolver);
    const status = result.ok ? 'active' : (publication.domainStatus === 'active' ? 'failed' : 'pending');
    const error = result.ok ? null : result.found.length ? 'DNS_POINTS_ELSEWHERE' : 'DNS_RECORD_NOT_FOUND';
    await this.prisma.$transaction(async (tx) => {
      await tx.sitePublication.update({ where: { projectId }, data: { domainStatus: status, domainCheckedAt: new Date(), domainError: error } });
      if (status !== publication.domainStatus) {
        await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'domain_checked', details: { domain: publication.customDomain, status, error } } });
      }
    });
    const view = await this.status(userId, projectId);
    return { data: { ...view.data, domainCheck: { ok: result.ok, found: result.found.slice(0, 5) } } };
  }

  async removeDomain(userId: string, projectId: string) {
    const { project } = await this.load(userId, projectId, true);
    const publication = project.publication;
    if (!publication?.customDomain) throw new ConflictException('DOMAIN_NOT_SET');
    await this.prisma.$transaction(async (tx) => {
      await tx.sitePublication.update({ where: { projectId }, data: { customDomain: null, domainStatus: null, domainCheckedAt: null, domainError: null } });
      await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'domain_removed', details: { domain: publication.customDomain } } });
    });
    return this.status(userId, projectId);
  }

  async settings(userId: string, projectId: string, input: { notifyTelegram: boolean; notifyEmail: boolean; formQuestion?: boolean }) {
    const { project } = await this.load(userId, projectId, true);
    if (!project.publication) throw new ConflictException('SITE_NOT_PUBLISHED');
    await this.prisma.sitePublication.update({ where: { projectId }, data: input });
    await this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'lead_notifications_changed', details: input } });
    return this.status(userId, projectId);
  }

  async leads(userId: string, projectId: string, cursor: string | undefined, limit: number) {
    await this.load(userId, projectId, true);
    if (cursor && !isUuid(cursor)) throw new BadRequestException('INVALID_CURSOR');
    const rows = await this.prisma.siteLead.findMany({
      where: { projectId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, name: true, contact: true, message: true, createdAt: true, telegramStatus: true, emailStatus: true },
    });
    const data = rows.slice(0, limit);
    return { data, meta: { nextCursor: rows.length > limit ? data[data.length - 1]?.id ?? null : null } };
  }

  async deleteLead(userId: string, projectId: string, leadId: string) {
    await this.load(userId, projectId, true);
    if (!isUuid(leadId)) throw new NotFoundException('LEAD_NOT_FOUND');
    const deleted = await this.prisma.siteLead.deleteMany({ where: { id: leadId, projectId } });
    if (deleted.count !== 1) throw new NotFoundException('LEAD_NOT_FOUND');
    await this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'lead_deleted', details: { leadId } } });
  }

  /** Client bookings of the published site: upcoming (from today, by time) or past (newest first). */
  async bookings(userId: string, projectId: string, scope: 'upcoming' | 'past') {
    const { project } = await this.load(userId, projectId, true);
    const now = new Date();
    const dayAgo = new Date(now.getTime() - 12 * 3_600_000);
    const rows = await this.prisma.booking.findMany({
      where: { projectId, ...(scope === 'upcoming' ? { endsAt: { gte: dayAgo } } : { endsAt: { lt: dayAgo } }) },
      orderBy: { startsAt: scope === 'upcoming' ? 'asc' : 'desc' }, take: 200,
      select: { id: true, serviceName: true, minutes: true, price: true, masterName: true, startsAt: true, endsAt: true, timezone: true, clientName: true, clientPhone: true, comment: true, status: true, telegramStatus: true, reminderStatus: true, reminderAt: true, cancelledAt: true, createdAt: true },
    });
    const live = project.publication?.status === 'live';
    return { data: { bookings: rows, live, siteName: project.name, emailReminders: Boolean(emailConfig()) && process.env.BOOKING_EMAIL_REMINDERS !== 'off', siteUrl: live && project.publication ? sitesConfig().urlFor(project.publication.slug) : null } };
  }

  /** A cancelled booking needs no reminder: the client's address is erased right away. */
  private dropReminder(reminderStatus: string | null) {
    return reminderStatus === 'pending' ? { reminderStatus: 'skipped', clientEmail: null, cancelLinkSealed: null } : {};
  }

  /**
   * Owner marks a booking: cancel it (the time becomes free again), or after the visit — came or did not come.
   * A cancelled client is told by e-mail when they left an address (kept until the reminder); otherwise the answer says
   * whom to call, because nobody else will tell them.
   */
  async setBookingStatus(userId: string, projectId: string, bookingId: string, status: 'cancelled_by_owner' | 'done' | 'no_show', reason: string | null = null) {
    const { project } = await this.load(userId, projectId, true);
    if (!isUuid(bookingId)) throw new NotFoundException('BOOKING_NOT_FOUND');
    const booking = await this.prisma.booking.findFirst({ where: { id: bookingId, projectId }, select: { id: true, status: true, startsAt: true, reminderStatus: true, clientEmail: true, clientName: true, clientPhone: true, serviceName: true, timezone: true } });
    if (!booking) throw new NotFoundException('BOOKING_NOT_FOUND');
    const allowed = status === 'cancelled_by_owner' ? booking.status === 'booked' : ['booked', 'done', 'no_show'].includes(booking.status) && booking.startsAt <= new Date();
    if (!allowed) throw new ConflictException(status === 'cancelled_by_owner' ? 'BOOKING_NOT_ACTIVE' : 'BOOKING_NOT_STARTED');
    const note = reason?.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 300) || null;
    await this.prisma.$transaction([
      // The client's address goes with the booking (dropReminder), whether or not the cancel e-mail is sent below.
      this.prisma.booking.update({ where: { id: booking.id }, data: { status, ...(status === 'cancelled_by_owner' ? { cancelledAt: new Date(), ...this.dropReminder(booking.reminderStatus), clientEmail: null, cancelLinkSealed: null } : {}) } }),
      this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'booking_status_changed', details: { bookingId, status, ...(note ? { reason: note } : {}) } } }),
    ]);
    let cancelNotice: { emailed: boolean; clientName: string; clientPhone: string } | null = null;
    if (status === 'cancelled_by_owner') {
      const emailed = booking.startsAt > new Date() && booking.clientEmail ? await this.emailCancel(project, booking, note).catch(() => false) : false;
      cancelNotice = { emailed, clientName: booking.clientName, clientPhone: booking.clientPhone };
    }
    const list = await this.bookings(userId, projectId, booking.startsAt.getTime() > Date.now() - 12 * 3_600_000 ? 'upcoming' : 'past');
    return { data: { ...list.data, cancelNotice } };
  }

  private async emailCancel(project: { name: string; publication: { slug: string; buildVersionId: string; customDomain: string | null; domainStatus: string | null } | null; id: string }, booking: { clientEmail: string | null; clientName: string; serviceName: string; startsAt: Date; timezone: string }, reason: string | null): Promise<boolean> {
    const config = emailConfig();
    if (!config || !booking.clientEmail || !project.publication) return false;
    const full = await this.prisma.project.findUnique({ where: { id: project.id }, select: { locale: true } });
    const version = await this.prisma.stageArtifactVersion.findUnique({ where: { id: project.publication.buildVersionId }, select: { content: true } });
    const meta = (version?.content as unknown as SiteArtifact | undefined)?.meta;
    const own = project.publication.domainStatus === 'active' && project.publication.customDomain ? `https://${project.publication.customDomain}` : null;
    const siteUrl = (own ?? sitesConfig().urlFor(project.publication.slug)).replace(/\/$/, '');
    const mail = runWithLocale(contentLocale(full?.locale ?? 'ru'), () => cancelEmail({
      siteName: project.name, siteUrl, serviceName: booking.serviceName, startsAt: booking.startsAt, timezone: booking.timezone, clientName: booking.clientName, reason,
      contacts: ((meta as { ownerContacts?: Array<{ label: string; value: string }> } | undefined)?.ownerContacts ?? []).slice(0, 4),
    }));
    return sendEmail(config, booking.clientEmail, mail.subject, mail.html);
  }

  /** Orders of the store: open ones (new, confirmed) first by time, or closed ones (done, cancelled) newest first. */
  async orders(userId: string, projectId: string, scope: 'open' | 'closed') {
    const { project } = await this.load(userId, projectId, true);
    const rows = await this.prisma.storeOrder.findMany({
      where: { projectId, status: { in: scope === 'open' ? ['new', 'confirmed'] : ['done', 'cancelled_by_owner', 'cancelled_by_client'] } },
      orderBy: { createdAt: scope === 'open' ? 'asc' : 'desc' }, take: 200,
      select: { id: true, number: true, items: true, itemsTiyn: true, deliveryTitle: true, deliveryTiyn: true, totalTiyn: true, paymentMethod: true, clientName: true, clientPhone: true, address: true, comment: true, status: true, telegramStatus: true, createdAt: true, updatedAt: true },
    });
    const live = project.publication?.status === 'live';
    return { data: { orders: rows, live, siteName: project.name, siteUrl: live && project.publication ? sitesConfig().urlFor(project.publication.slug) : null } };
  }

  /** Owner moves an order along: new → confirmed → done; a new or confirmed order can be cancelled. */
  async setOrderStatus(userId: string, projectId: string, orderId: string, status: 'confirmed' | 'done' | 'cancelled_by_owner') {
    await this.load(userId, projectId, true);
    if (!isUuid(orderId)) throw new NotFoundException('ORDER_NOT_FOUND');
    const order = await this.prisma.storeOrder.findFirst({ where: { id: orderId, projectId }, select: { id: true, status: true } });
    if (!order) throw new NotFoundException('ORDER_NOT_FOUND');
    const from: Record<typeof status, string[]> = { confirmed: ['new'], done: ['new', 'confirmed'], cancelled_by_owner: ['new', 'confirmed'] };
    if (!from[status].includes(order.status)) throw new ConflictException('ORDER_STATUS_NOT_ALLOWED');
    // The condition on the old status makes a change made in the meantime (for example, the client cancelling) win.
    const updated = await this.prisma.storeOrder.updateMany({ where: { id: order.id, status: order.status }, data: { status } });
    if (!updated.count) throw new ConflictException('ORDER_STATUS_NOT_ALLOWED');
    await this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'order_status_changed', details: { orderId, status } } });
    return this.orders(userId, projectId, status === 'confirmed' ? 'open' : 'closed');
  }
}
