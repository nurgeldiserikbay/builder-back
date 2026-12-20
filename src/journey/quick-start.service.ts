import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { tr } from '../i18n/i18n.js';
import { contentImageIds, defaultDesign, templateContent, type Brief, type ContentArtifact, type DesignArtifact, type Offer } from './artifacts.js';
import { definitionOf, type StageKey } from './catalog.js';
import { JourneyCore, acceptRoles, editableProject, inProject, validationError, writeRoles } from './journey-core.js';
import { JourneyService } from './journey.service.js';
import { templateProcess, type BusinessProcess } from './process.js';
import {
  QUICK_LIMITS, busyOf, emptyFacts, normalizeFacts, quickAssumptions, quickBrief, quickIssues, quickOffer, quickSchedule, quickStory, readQuickStart, trialMaster, trialSlots,
  type QuickFacts, type QuickStart,
} from './quick-start.js';
import { situationOf } from './situations.js';
import { TIMEZONES, openDays, weekdayShort, type Schedule } from './schedule.js';
import { renderSite } from './site-renderer.js';
import { isSatisfied } from './stage-state.js';
import { templateFeatures } from './webapp.js';

type Ctx = Awaited<ReturnType<JourneyCore['load']>>;
/** Once one of these has a version, the facts live there: the short path shows them and no longer keeps its own. */
const FACT_STAGES: StageKey[] = ['story', 'goal', 'offer', 'schedule'];

@Injectable()
export class QuickStartService {
  constructor(private readonly prisma: PrismaService, private readonly core: JourneyCore, private readonly journey: JourneyService) {}

  private async load(userId: string, projectId: string, access: 'members' | 'write' | 'accept') {
    const ctx = await this.core.load(userId, projectId, access);
    if (ctx.type.key !== 'booking' || ctx.viewer.kind !== 'member') throw new NotFoundException('QUICK_START_NOT_AVAILABLE');
    return ctx;
  }
  private async stored(ctx: Ctx): Promise<QuickStart & { intro: string | null }> {
    const row = await this.prisma.project.findUniqueOrThrow({ where: { id: ctx.project.id }, select: { quickStart: true, summary: true, name: true } });
    const saved = readQuickStart(row.quickStart);
    return { facts: saved?.facts ?? emptyFacts(row.name, row.summary ?? ''), trials: saved?.trials ?? [], intro: row.summary };
  }
  private editable = (ctx: Ctx) => FACT_STAGES.every((key) => !this.core.stageOf(ctx, key).currentVersionId);
  private async content<T>(ctx: Ctx, key: StageKey): Promise<T | null> {
    const stage = this.core.stageOf(ctx, key);
    return ((await this.core.versionContent(stage.currentVersionId ?? stage.approvedVersionId))?.content as T | undefined) ?? null;
  }
  private async sources(ctx: Ctx, facts: QuickFacts) {
    const [brief, offer, schedule] = await Promise.all([this.content<Brief>(ctx, 'goal'), this.content<Offer>(ctx, 'offer'), this.content<Schedule>(ctx, 'schedule')]);
    return inProject(ctx, () => ({ brief: brief ?? quickBrief(facts), offer: offer ?? quickOffer(facts), schedule: schedule ?? quickSchedule(facts) }));
  }

  async view(userId: string, projectId: string) {
    const ctx = await this.load(userId, projectId, 'members');
    const { facts, trials } = await this.stored(ctx);
    const { offer, schedule } = await this.sources(ctx, facts);
    const editable = this.editable(ctx);
    const open = editableProject(ctx.project.status);
    const prices = new Map(offer.services.map((service) => [service.name, service.price]));
    const left = ctx.route.filter((key) => key !== 'build' && !isSatisfied(ctx.statuses[key]));
    return { data: {
      state: editable ? 'draft' as const : left.length ? 'in_stages' as const : 'assembled' as const,
      canEdit: editable && open && writeRoles.has(ctx.role), canTry: open && writeRoles.has(ctx.role), canAssemble: left.length > 0 && open && acceptRoles.has(ctx.role),
      facts, issues: editable ? quickIssues(facts) : [], limits: QUICK_LIMITS, timezones: TIMEZONES, weekdays: [0, 1, 2, 3, 4, 5, 6].map(weekdayShort),
      services: schedule.services.map((service) => ({ ...service, price: prices.get(service.name) ?? null })), timezone: schedule.timezone,
      trials: [...trials].sort((a, b) => a.startsAt.localeCompare(b.startsAt)),
      cancelOptions: situationOf('booking_cancel')!.options.map((option) => ({ value: option.value, label: tr(option.label) })),
      assumptions: quickAssumptions(),
      stages: left.map((key) => ({ key, title: this.core.title(ctx, key), action: this.core.stageOf(ctx, key).currentVersionId ? 'accept' as const : definitionOf(key).optional ? 'skip' as const : 'fill' as const })),
    } };
  }

  async save(userId: string, projectId: string, raw: unknown) {
    const ctx = await this.load(userId, projectId, 'write');
    if (!this.editable(ctx)) throw new ConflictException('QUICK_START_IN_STAGES');
    let facts: QuickFacts;
    try { facts = normalizeFacts(raw); } catch (error) { return validationError(error); }
    await this.change(projectId, (current) => ({ facts, trials: current?.trials ?? [] }));
    return { data: { issues: quickIssues(facts) } };
  }

  /** One writer at a time: two people booking the same trial time see one success. */
  private async change(projectId: string, next: (current: QuickStart | null) => QuickStart): Promise<QuickStart> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM projects WHERE id = ${projectId}::uuid FOR UPDATE`;
      const row = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: { quickStart: true } });
      const value = next(readQuickStart(row.quickStart));
      await tx.project.update({ where: { id: projectId }, data: { quickStart: JSON.parse(JSON.stringify(value)) } });
      return value;
    });
  }

  async preview(userId: string, projectId: string) {
    const ctx = await this.load(userId, projectId, 'members');
    const { facts } = await this.stored(ctx);
    const { brief, offer, schedule } = await this.sources(ctx, facts);
    const content = await this.content<ContentArtifact>(ctx, 'content') ?? inProject(ctx, () => templateContent(brief, offer));
    const html = renderSite({
      brief, offer, content, design: await this.content<DesignArtifact>(ctx, 'design') ?? defaultDesign, locale: ctx.project.locale, draft: true,
      images: await this.core.imageInfo(projectId, contentImageIds(content)),
      booking: { schedule, prices: Object.fromEntries(schedule.services.map((service) => [service.name, offer.services.find((item) => item.name === service.name)?.price ?? null])) },
      contractVersion: null, expectedContractVersion: null, sitemap: null, store: null,
    }, null);
    return { data: { html: await this.core.inline(projectId, html) } };
  }

  async slots(userId: string, projectId: string, service: string, day: string | null, now = new Date()) {
    const ctx = await this.load(userId, projectId, 'members');
    const { facts, trials } = await this.stored(ctx);
    const { schedule } = await this.sources(ctx, facts);
    if (!schedule.services.some((item) => item.name === service)) throw new BadRequestException('SERVICE_NOT_FOUND');
    const days = openDays(schedule, service, trialMaster(schedule, service), busyOf(schedule, trials), now).map((item) => item.day);
    const chosen = day && days.includes(day) ? day : days[0] ?? null;
    return { data: { days, day: chosen, timezone: schedule.timezone, slots: chosen ? trialSlots(schedule, trials, service, chosen, now).map(({ startsAt, endsAt }) => ({ startsAt, endsAt })) : [] } };
  }

  async book(userId: string, projectId: string, service: string, start: string, now = new Date()) {
    const ctx = await this.load(userId, projectId, 'write');
    const { facts } = await this.stored(ctx);
    const { schedule } = await this.sources(ctx, facts);
    if (!schedule.services.some((item) => item.name === service)) throw new BadRequestException('SERVICE_NOT_FOUND');
    const at = new Date(start);
    if (Number.isNaN(at.getTime())) throw new BadRequestException('BOOKING_TIME_INVALID');
    const id = randomUUID();
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: schedule.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
    await this.change(projectId, (current) => {
      // Past trials say nothing any more and only take up room.
      const trials = (current?.trials ?? []).filter((trial) => new Date(trial.endsAt) > now);
      if (trials.length >= QUICK_LIMITS.trials) throw new ConflictException('QUICK_START_TRIALS_LIMIT');
      const slot = trialSlots(schedule, trials, service, day, now).find((item) => item.startsAt.getTime() === at.getTime());
      if (!slot) throw new ConflictException('BOOKING_SLOT_TAKEN');
      return { facts: current?.facts ?? facts, trials: [...trials, { id, service, startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString() }] };
    });
    return { data: { id } };
  }

  async cancel(userId: string, projectId: string, id: string) {
    const ctx = await this.load(userId, projectId, 'write');
    const { facts } = await this.stored(ctx);
    await this.change(projectId, (current) => ({ facts: current?.facts ?? facts, trials: (current?.trials ?? []).filter((trial) => trial.id !== id) }));
    return { data: { id } };
  }

  /**
   * Fills the stages from the owner's facts and accepts them one by one through the same checks as by hand, then builds the
   * site. The built site itself is not accepted and nothing is published: the owner looks at it first. Stages the owner
   * has already done stay as they are; a stage that cannot be accepted stops the run, and the next run goes on from it.
   */
  async assemble(userId: string, projectId: string) {
    const first = await this.load(userId, projectId, 'accept');
    const { facts, intro } = await this.stored(first);
    if (this.editable(first)) {
      const issue = quickIssues(facts)[0];
      if (issue) throw new BadRequestException(`QUICK_START_INCOMPLETE:${issue.key}`);
    }
    const done: StageKey[] = [];
    for (const key of first.route) {
      const ctx = await this.core.load(userId, projectId, 'accept');
      const stage = this.core.stageOf(ctx, key);
      if (isSatisfied(stage.status)) continue;
      try {
        // Someone else's work in progress is theirs to finish.
        if (await this.prisma.stageAssignment.count({ where: { stageId: stage.id, role: 'lead', status: { in: ['invited', 'active'] } } })) throw new ConflictException('STAGE_HAS_SPECIALIST');
        if (key === 'build') { await this.journey.build(userId, projectId); break; }
        if (!stage.currentVersionId && definitionOf(key).optional) {
          await this.journey.skip(userId, projectId, key, inProject(ctx, () => tr('Короткий путь: сайт собран из услуг и часов работы, к этому этапу можно вернуться.')));
        } else {
          const versionId = stage.currentVersionId ?? (await this.journey.saveDraft(userId, projectId, key, {
            content: await this.draft(ctx, key, facts, intro), baseVersionId: null, note: inProject(ctx, () => tr('Короткий путь: заполнено по вашим ответам')),
          })).data.versionId;
          await this.journey.accept(userId, projectId, key, versionId);
        }
        done.push(key);
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        return { data: { done, built: false, stopped: { key, title: this.core.title(ctx, key), code: error.message } } };
      }
    }
    await this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'quick_start_assembled', details: { stages: done } } });
    return { data: { done, built: true, stopped: null } };
  }

  private async draft(ctx: Ctx, key: StageKey, facts: QuickFacts, intro: string | null): Promise<unknown> {
    const { brief, offer, schedule } = await this.sources(ctx, facts);
    const process = await this.content<BusinessProcess>(ctx, 'process');
    return inProject(ctx, () => {
      switch (key) {
        case 'story': return quickStory(facts, intro);
        case 'goal': return brief;
        case 'process': return { ...templateProcess('booking', brief), situations: facts.cancel ? [{ key: 'booking_cancel', answer: facts.cancel }] : [] };
        case 'features': return templateFeatures(brief, process, 'site');
        case 'offer': return offer;
        case 'schedule': return schedule;
        case 'techplan': return { ownerNotes: null };
        case 'content': return templateContent(brief, offer);
        case 'design': return defaultDesign;
        default: throw new ConflictException('STAGE_NOT_EDITABLE');
      }
    });
  }
}
