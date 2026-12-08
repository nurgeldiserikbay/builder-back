import { pathsMarkdown, type CustomerPaths, actionAvailable, pathActions, pathSources, PATH_ACTION_LABELS, PATH_SOURCE_LABELS, PATHS_LIMITS } from './paths.js';
import { watermarkLabel } from './watermark.js';
import { launchItems, launchMarkdown, normalizeLaunch } from './launch.js';
import { CASE_CLASSES, CASE_METHODS, TESTPLAN_LIMITS, normalizeTestPlan, templateTestPlan, testPlanMarkdown, type TestPlan } from './testplan.js';
import { EXECUTORS, ROADMAP_LIMITS, normalizeRoadmap, roadmapMarkdown, scheduleOf, templateRoadmap, type Roadmap } from './roadmap.js';
import { CHANNELS, CONTRACT_LIMITS, METHODS, contractsMarkdown, contractsMigration, contractsOpenApi, normalizeContracts, templateContracts, type Contracts } from './contracts.js';
import { stageRequests, UNSETTLED_REQUESTS } from './stage-requests.js';
import { conceptDocument, importConceptText, normalizeConcept, slugFile, type Concept, type ConceptInputs } from './concept.js';
import { markdownToDocx } from './docx.js';
import { ideaMarkdown, importIdeaText, type IdeaReview } from './idea.js';
import { EFFORT_HOURS, ESTIMATE_LIMITS, importSuggestionsText, normalizeSuggestions, processWithSuggestedSteps, suggestionsMarkdown, type Suggestions } from './suggestions.js';
import { tr } from '../i18n/i18n.js';
import { cardFor } from '../choices/cards.js';
import { assertBrowserGate } from '../quality/browser-gate.js';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { WorktimeService } from './worktime.service.js';
import { SLOT_STEPS, TIMEZONES, WEEKDAYS, templateSchedule, hoursText, weekdayShort, type Schedule } from './schedule.js';
import { capabilitiesFor, normalizeProcess, PROCESS_LIMITS } from './process.js';
import { PHASES_VERSION, guideFor, phaseOf, phasesOf } from './phases.js';
import { TYPE_QUESTIONS, TYPE_QUESTIONS_VERSION, hintAnswers, parseAnswers, suggestType, type TypeAnswers } from './type-suggest.js';
import { SITUATIONS_VERSION, situationsFor } from './situations.js';
import { bookingApiContract, sameTechPlan, techPlanDesign, techPlanMarkdown, techPlanNotes, type TechPlan } from './techplan.js';
import { expandedSchema, type ArchitectureDesign } from './architecture.js';

import { PrismaService } from '../database/prisma.service.js';
import { stageFor, stageTitle, knownStagesOf, ROUTE_CATALOG_VERSION, projectTypes, routeInputs, statusExplanations, type StageKey, definitionOf, moduleStageDefinition, isModuleStageKey, moduleKeyOf } from './catalog.js';
import { syncModuleStages, MODULE_REMOVED_NOTE } from './module-stages.js';
import { dataNames } from './screen-access.js';
import { mergeIntoMainLine, mergePreview } from '../agent/module-branch.js';
import { setPlanBaseline } from './plan-schedule.service.js';
import { appMonitoringView } from '../monitoring/app-monitor.js';
import { changedKeys, completenessIssues, importBriefText, importStoryText, storyMarkdown, briefFromStory, briefOf, importContentText, importOfferText, lockableKeys, stableStringify, normalizeArtifact, sectionTypeLabels, importCatalogText, type Brief, type Story, type ContentArtifact, type Offer, type SiteArtifact, aiLocksFor } from './artifacts.js';
import { checkSite, corners, fonts, heroLayouts, palettes, renderPages, renderSite, siteMeta } from './site-renderer.js';
import { RESERVED_PATHS, SITEMAP_LIMITS, templateSitemap, type Sitemap } from './sitemap.js';
import { CATALOG_LIMITS, templateCatalog, tenge, type Catalog } from './products.js';
import { type StageAiProvider } from './stage-ai.js';
import { BillingService } from '../billing/billing.service.js';
import { canEdit, directDependents, inputsSatisfied, isSatisfied, nextStage, reopenStage, unlockDependents } from './stage-state.js';
import { JourneyCore } from './journey-core.js';
import { StageAiService } from './stage-ai.service.js';
import { StageReviewService } from './stage-review.service.js';
import { OUTPUTS_VERSION, missingRequired, stageOutputs } from './stage-outputs.js';

const withoutOutputs = (type: string) => type === 'site' || type === 'handoff';
import { ChangeNoticesService } from './change-notices.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { APPROVER_ROLES, approvalState, approveBlocker, checkPolicy, policyText, readPolicy, type ApprovalPolicy } from '../team/team-rules.js';
import { qualityReport } from '../quality/quality.js';
import { BrowserChecksService } from '../quality/browser-checks.js';
import { CommentsService } from './comments.service.js';
import { docxParagraphs, DocumentError, pdfParagraphs, textParagraphs, type Paragraph } from '../analysis/document-analysis.js';
import { importSpec, importSpecText, type SpecImport } from './spec-import.js';
import { FIRST_VERSION_SOFT_LIMIT, buildHandoff as buildHandoffPackage, normalizeFeatures, renderPrototype, specMarkdown, type AppFeatures, type AppScreens, type HandoffArtifact } from './webapp.js';
import type { BusinessProcess } from './process.js';
import { inProject, normalizeFor, acceptRoles, editableProject, notEditableCode, normalizedOrRaw, isUuid, validationError } from './journey-core.js';

/** The stored design of a plan, if it has a valid one; a broken one reads as none rather than failing the page. */
const techPlanDesignOf = (content: unknown): ArchitectureDesign | null => { try { return techPlanDesign(content); } catch { return null; } };

export type ProjectAction = 'pause' | 'complete' | 'resume' | 'cancel' | 'archive' | 'unarchive';

@Injectable()
export class JourneyService {
  constructor(
    private readonly prisma: PrismaService, private readonly billing: BillingService, private readonly worktime: WorktimeService,
    private readonly core: JourneyCore, private readonly stageAi: StageAiService, private readonly changes: ChangeNoticesService,
    private readonly review: StageReviewService,
  ) {}

  /**
   * Answers hinted by the description are pre-selected; the owner's own answers win. The questions not needed any more
   * (the size one once the business books, sells or needs accounts) are left out.
   */
  typeSuggestion(description: string, rawAnswers: unknown) {
    const hinted = hintAnswers(description);
    const given = parseAnswers(rawAnswers);
    const answers: TypeAnswers = { ...hinted, ...given };
    const result = suggestType(answers);
    const decidedByNeed = (['appointments', 'products', 'accounts'] as const).some((key) => answers[key] === true);
    return {
      data: {
        version: TYPE_QUESTIONS_VERSION,
        questions: TYPE_QUESTIONS.filter((question) => !(question.onlyIfNoneOf && decidedByNeed)),
        hinted, answers,
        suggestion: 'type' in result ? { type: result.type, reason: result.reason, alternatives: result.alternatives } : null,
        missing: result.missing,
      },
    };
  }

  catalog() {
    return {
      data: {
        version: ROUTE_CATALOG_VERSION,
        projectTypes: Object.values(projectTypes).map((type) => ({
          ...type,
          stages: type.stages.map((key) => ({ key, title: stageTitle(key, type.key), outcome: definitionOf(key).outcome, importHint: definitionOf(key).importHint })),
        })),
      },
    };
  }

  async journey(userId: string, projectId: string) {
    let ctx = await this.core.load(userId, projectId, 'read');
    // A plan accepted before module stages existed gets them once, the first time the project is opened.
    if (await this.backfillModuleStages(ctx, userId)) ctx = await this.core.load(userId, projectId, 'read');
    const versionIds = ctx.stages.flatMap((stage) => [stage.currentVersionId, stage.approvedVersionId]).filter((id): id is string => Boolean(id));
    const versions = await this.prisma.stageArtifactVersion.findMany({ where: { id: { in: versionIds } }, select: { id: true, versionNumber: true } });
    const numberOf = (id: string | null) => versions.find((version) => version.id === id)?.versionNumber ?? null;
    const approved = ctx.route.filter((key) => isSatisfied(ctx.statuses[key])).length;
    const visible = ctx.route.filter((key) => this.core.canRead(ctx, key));
    const specialist = ctx.viewer.kind === 'specialist';
    const next = specialist ? visible.find((key) => !isSatisfied(ctx.statuses[key])) ?? null : nextStage(ctx.route, ctx.statuses);
    const nextStatus = next ? ctx.statuses[next] : null;
    const title = next ? this.core.title(ctx, next) : '';
    const nextText = !next ? (specialist ? 'Ваш этап принят владельцем. Спасибо за работу!' : 'Все этапы приняты. Опубликуйте сайт или скачайте результат ниже. Вернуться к любому этапу можно в любой момент.')
      : next && ctx.openNotices.some((notice) => notice.targetKey === next) ? tr("Изменился этап, на котором построен «{0}». Посмотрите, что изменилось, и решите: принять, оставить как есть или обсудить.", [title])
      : nextStatus === 'stale' ? tr("Изменился предыдущий этап. Проверьте «{0}» и подтвердите или обновите.", [title])
        : nextStatus === 'in_review' ? (specialist ? tr("Этап «{0}» на приёмке у владельца. Пока он проверяет, вносить изменения нельзя.", [title]) : tr("Специалист отправил этап «{0}» на приёмку. Проверьте и примите или верните на доработку.", [title]))
          : nextStatus === 'changes_requested' ? tr("Владелец попросил доработать этап «{0}».", [title])
            : nextStatus === 'awaiting_lead' ? tr("Этап «{0}» ждёт, когда приглашённый специалист примет приглашение. Вы можете продолжить сами.", [title])
              : nextStatus === 'in_progress' ? (specialist ? tr("Доработайте этап «{0}» и отправьте владельцу на приёмку.", [title]) : tr("Проверьте черновик этапа «{0}» и примите его, если всё устраивает.", [title]))
                : tr("Начните этап «{0}». {1}", [title, definitionOf(next).outcome]);
    const ai = this.core.ai();
    // Who works on each stage, for the project map. Owners and managers see specialists; a specialist sees only themself.
    const leads = new Map<string, { kind: 'specialist' | 'invited'; name: string }>();
    const consultants = new Map<string, number>();
    if (!specialist) {
      const rows = await this.prisma.stageAssignment.findMany({
        where: { projectId, status: { in: ['invited', 'active'] } },
        select: { role: true, status: true, email: true, stage: { select: { stageKey: true } }, user: { select: { name: true, email: true } } },
      });
      for (const row of rows) {
        const key = row.stage.stageKey;
        if (row.role === 'lead') leads.set(key, { kind: row.status === 'invited' ? 'invited' : 'specialist', name: row.user?.name || row.user?.email || row.email });
        else consultants.set(key, (consultants.get(key) ?? 0) + 1);
      }
    }
    const canAccept = ctx.viewer.kind === 'member' && acceptRoles.has(ctx.role);
    const technology = (await this.prisma.projectChoice.findUnique({ where: { projectId_cardKey: { projectId, cardKey: 'technologies' } }, select: { optionKey: true } }))?.optionKey ?? null;
    const discussing = ctx.openNotices.filter((notice) => notice.status === 'discussing').map((notice) => notice.id);
    const lastSides = discussing.length ? await this.prisma.changeMessage.findMany({ where: { noticeId: { in: discussing } }, orderBy: { createdAt: 'desc' }, distinct: ['noticeId'], select: { noticeId: true, side: true } }) : [];
    const actsFor = (key: StageKey) => {
      if (specialist) { const mine = this.core.assignmentFor(ctx, key); return mine?.role === 'lead' && mine.status === 'active'; }
      // When a specialist leads the stage, they decide; the owner can step in from the stage page.
      return canAccept && !leads.has(key);
    };
    const needsYou = (key: StageKey): string | null => {
      // Nothing waits for anyone in a paused, cancelled, completed or archived project.
      if (!editableProject(ctx.project.status)) return null;
      const status = ctx.statuses[key];
      const incoming = ctx.openNotices.filter((notice) => notice.targetKey === key);
      if (incoming.some((notice) => notice.status === 'open') && actsFor(key)) return 'Изменился вход — решите';
      if (incoming.some((notice) => notice.status === 'discussing' && lastSides.find((row) => row.noticeId === notice.id)?.side === 'source') && actsFor(key)) return 'Есть ответ — решите';
      const waitingForSource = ctx.openNotices.some((notice) => notice.sourceKey === key && notice.status === 'discussing' && lastSides.find((row) => row.noticeId === notice.id)?.side !== 'source');
      if (waitingForSource && actsFor(key)) return 'Ответьте на вопрос по изменению';
      if (specialist) {
        const mine = this.core.assignmentFor(ctx, key);
        return mine?.role === 'lead' && mine.status === 'active' && (status === 'in_progress' || status === 'changes_requested' || status === 'ready') ? 'Ваш ход' : null;
      }
      if (!canAccept) return null;
      if (status === 'in_review') return 'Проверьте и примите';
      if (status === 'stale') return 'Изменился предыдущий этап';
      if (key === next && !leads.has(key) && (status === 'ready' || status === 'in_progress' || status === 'changes_requested')) return 'Ваш ход';
      return null;
    };
    return {
      data: {
        project: {
          id: ctx.project.id, name: ctx.project.name, status: ctx.project.status, locale: ctx.project.locale, role: ctx.role,
          projectType: ctx.type.key, typeTitle: ctx.type.title, resultExplanation: ctx.type.resultExplanation, startStageKey: ctx.project.startStageKey,
          routeVersion: ctx.project.routeVersion, changeResponseDays: ctx.project.changeResponseDays, technology,
        },
        viewer: this.core.viewerInfo(ctx),
        // Change proposals waiting for a decision (owners and managers), or the specialist's own open ones.
        openProposals: await this.prisma.changeProposal.count({ where: { projectId, status: 'open', ...(canAccept ? {} : { authorUserId: userId }) } }),
        progress: { accepted: approved, total: ctx.route.length, percent: Math.round((approved / ctx.route.length) * 100) },
        // The common path: phases with progress. Launch and the life after it follow the publication of a website and
        // are shown to the project's own members only.
        phases: {
          version: PHASES_VERSION,
          items: phasesOf(
            visible.map((key) => ({ key, done: isSatisfied(ctx.statuses[key]) })),
            ctx.viewer.kind === 'member' && ctx.type.key !== 'web_app'
              ? { applies: true, live: Boolean(await this.prisma.sitePublication.findFirst({ where: { projectId, status: 'live' }, select: { id: true } })) }
              : null,
          ),
        },
        nextAction: next ? { stageKey: next, title: this.core.title(ctx, next), text: nextText } : { stageKey: null, title: 'Готово', text: nextText },
        stages: visible.map((key) => {
          const stage = this.core.stageOf(ctx, key);
          const definition = stageFor(key, ctx.type.key);
          return {
            key, title: stage.title || definition.title, moduleKey: stage.moduleKey, purpose: definition.purpose, outcome: definition.outcome, phase: phaseOf(key), aiLevel: definition.ai.level, contract: Boolean(definition.contract),
            status: stage.status, statusLabel: statusExplanations[stage.status].label, statusExplanation: statusExplanations[stage.status].explanation,
            inputs: routeInputs(ctx.route, key).map((input) => ({ key: input, title: this.core.title(ctx, input), satisfied: isSatisfied(ctx.dep[input]) })),
            currentVersionNumber: numberOf(stage.currentVersionId), acceptedVersionNumber: numberOf(stage.approvedVersionId),
            acceptedAt: stage.approvedAt, updatedAt: stage.updatedAt,
            people: {
              lead: specialist ? { kind: 'you' as const, name: null } : leads.get(key) ?? { kind: 'owner' as const, name: null },
              consultants: consultants.get(key) ?? 0,
            },
            needsYou: needsYou(key),
            changes: {
              incoming: ctx.openNotices.filter((notice) => notice.targetKey === key).map((notice) => ({ id: notice.id, sourceKey: notice.sourceKey, status: notice.status })),
              outgoing: ctx.openNotices.filter((notice) => notice.sourceKey === key).map((notice) => ({ id: notice.id, targetKey: notice.targetKey, status: notice.status })),
            },
          };
        }),
        ai: { configured: Boolean(ai), provider: ai?.name ?? null, remainingToday: ai ? await this.core.remainingAiRuns(projectId) : 0, month: ctx.viewer.kind === 'member' ? await this.billing.remainingAi(projectId) : null },
      },
    };
  }

  async stage(userId: string, projectId: string, key: string) {
    const ctx = await this.core.load(userId, projectId, 'read', key);
    const stage = this.core.stageOf(ctx, key);
    const stageKey = key as StageKey;
    const definition = stageFor(stageKey, ctx.type.key);
    const changesPending = ctx.openNotices.some((notice) => notice.targetKey === stageKey);
    const waiting = this.core.waitingBranches(ctx, stageKey);
    // What accepting this stage will do to the stages built on it: start them, or notify those that already have work.
    const dependents = directDependents(ctx.route, stageKey).filter((item) => this.core.canRead(ctx, item)).map((item) => {
      const dependent = this.core.stageOf(ctx, item);
      const hasWork = Boolean(dependent.currentVersionId) || ['approved', 'imported', 'stale'].includes(dependent.status);
      return { key: item, title: this.core.title(ctx, item), status: dependent.status, hasWork, opens: dependent.status === 'locked' && inputsSatisfied(ctx.route, { ...ctx.dep, [stageKey]: 'approved' }, item) };
    });
    const inputs = await this.core.viewInputs(ctx, stageKey);
    const extras = await this.core.extraReads(ctx, stageKey);
    const [current, versions, instructions] = await Promise.all([
      this.prisma.stageArtifactVersion.findUnique({ where: { id: stage.currentVersionId ?? '00000000-0000-4000-8000-000000000000' }, select: { id: true, versionNumber: true, content: true, origin: true, note: true, createdAt: true, createdByUserId: true, generationRunId: true } }),
      this.prisma.stageArtifactVersion.findMany({ where: { stageId: stage.id }, orderBy: { versionNumber: 'desc' }, take: 30, select: { id: true, versionNumber: true, origin: true, note: true, createdAt: true, generationRunId: true } }),
      this.prisma.stageInstruction.findMany({
        where: { projectId, OR: [{ stageId: stage.id }, { kind: 'project_rule' }] },
        orderBy: { createdAt: 'desc' }, take: 50,
        select: { id: true, kind: true, status: true, text: true, targetKey: true, createdAt: true, stageId: true },
      }),
    ]);
    const runIds = versions.map((version) => version.generationRunId).filter((id): id is string => Boolean(id));
    const runs = runIds.length ? await this.prisma.generationRun.findMany({ where: { id: { in: runIds } }, select: { id: true, provider: true, model: true, instructionId: true, targetKey: true, ruleIds: true } }) : [];
    const instructionText = (id: string | null) => instructions.find((item) => item.id === id)?.text ?? null;
    const ai = this.core.ai();
    const site = definition.artifactType === 'site' && current ? current.content as unknown as SiteArtifact : null;
    const assignment = this.core.assignmentFor(ctx, stageKey);
    // Schedule has no AI: the editor starts from the accepted services and a typical working day.
    const techPlanPreview = definition.artifactType === 'techplan' && inputsSatisfied(ctx.route, ctx.dep, stageKey)
      ? await this.core.techPlanFor(ctx, stageKey, (current?.content as unknown as TechPlan | undefined)?.ownerNotes ?? null, techPlanDesignOf(current?.content)) : null;
    // Titles are translated like every stage title on this page.
    const requests = await stageRequests(this.prisma, projectId, stage.id).then((value) => ({ outgoing: value.outgoing.map((item) => ({ ...item, fromTitle: tr(item.fromTitle), targetTitle: tr(item.targetTitle) })), incoming: value.incoming.map((item) => ({ ...item, fromTitle: tr(item.fromTitle), targetTitle: tr(item.targetTitle) })) }));
    const concept = definition.artifactType === 'concept' ? await this.conceptView(ctx, stageKey, current?.content ?? null) : null;
    const contracts = definition.artifactType === 'contracts' ? await this.contractsView(ctx, stageKey, current?.content ?? null) : null;
    const roadmap = definition.artifactType === 'roadmap' ? await this.roadmapView(ctx, stageKey, current?.content ?? null) : null;
    const launch = definition.artifactType === 'launch' ? await this.core.launchFacts(ctx, stageKey).then(async (facts) => {
      // After launch: how the platform (or the owner's agent) watches the application.
      const monitoring = await inProject(ctx, () => appMonitoringView(this.prisma, ctx.project.id));
      return inProject(ctx, () => ({ facts, items: launchItems(facts), markdown: current ? launchMarkdown(normalizeLaunch(current.content), facts) : null, monitoring }));
    }) : null;
    const testplan = definition.artifactType === 'testplan' ? await this.testPlanView(ctx, stageKey, current?.content ?? null) : null;
    const moduleStage = definition.artifactType === 'module' ? await this.moduleView(ctx, stageKey) : null;
    const techPlanOutdated = Boolean(techPlanPreview && current && !sameTechPlan(techPlanPreview, current.content as unknown as TechPlan));
    const scheduleTemplate = definition.artifactType === 'schedule' && !current
      ? await this.core.acceptedInputs(ctx, stageKey).then((inputs) => inProject(ctx, () => templateSchedule(inputs.offer?.content as Offer | undefined ?? null))) : null;
    const owner = ctx.viewer.kind === 'member' && acceptRoles.has(ctx.role) && editableProject(ctx.project.status);
    const writable = canEdit(stage.status) && this.core.canWrite(ctx, stageKey) && editableProject(ctx.project.status);
    const approval = await this.approvalView(ctx, userId, key, current);
    const policyActive = Boolean(approval.policy);
    const blockingComments = await CommentsService.openBlocking(this.prisma, stage.id);
    const review = current && definition.artifactType !== 'site' && definition.artifactType !== 'handoff'
      ? await this.review.view(ctx, userId, projectId, stageKey, stage.id, current) : null;
    // The hand-over list: what this stage gives the stages built on it (only those on this project's route).
    const consumers = ctx.type.stages.filter((other) => ctx.stages.some((item) => item.stageKey === other) && definitionOf(other as StageKey).inputs.includes(stageKey)).map((other) => this.core.title(ctx, other as StageKey));
    const outputs = current && !withoutOutputs(definition.artifactType) ? { version: OUTPUTS_VERSION, for: consumers, items: stageOutputs(definition.artifactType, current.content, await this.core.checkContext(ctx, stageKey)) } : null;
    const suggestions = await this.prisma.stageInstruction.findMany({
      where: { stageId: stage.id, kind: 'suggestion' }, orderBy: { createdAt: 'desc' }, take: 30,
      select: { id: true, text: true, targetKey: true, status: true, authorUserId: true, createdAt: true },
    });
    const authorIds = [...new Set(suggestions.map((item) => item.authorUserId))];
    const authors = authorIds.length ? await this.prisma.user.findMany({ where: { id: { in: authorIds } }, select: { id: true, name: true, email: true } }) : [];
    // Unreviewed specialist time that accepting the stage will accept too: shown next to «Принять».
    const pendingTime = owner && stage.status !== 'approved' ? await this.worktime.pendingOnStage(stage.id) : null;
    return {
      data: {
        viewer: this.core.viewerInfo(ctx),
        suggestions: suggestions.map((item) => {
          const author = authors.find((user) => user.id === item.authorUserId);
          return { id: item.id, text: item.text, targetKey: item.targetKey, status: item.status, createdAt: item.createdAt, author: author?.name ?? author?.email ?? null };
        }),
        stage: {
          key: stageKey, title: stage.title || definition.title, moduleKey: stage.moduleKey, purpose: definition.purpose, outcome: definition.outcome, artifactType: definition.artifactType,
          phase: phaseOf(stageKey), guide: guideFor(stageKey, ctx.type.key),
          status: stage.status, statusLabel: statusExplanations[stage.status].label, statusExplanation: statusExplanations[stage.status].explanation,
          acceptance: definition.acceptance, acceptExplanation: definition.acceptExplanation, importHint: definition.importHint,
          fields: definition.fields ?? null, lockedKeys: stage.lockedKeys, acceptedVersionId: stage.approvedVersionId,
          canEdit: writable,
          blockingComments,
          canAccept: owner && !policyActive && blockingComments === 0 && (review?.uncoveredBlocking.length ?? 0) === 0 && !missingRequired(outputs?.items ?? []).length && Boolean(stage.currentVersionId) && !changesPending && waiting.length === 0 && !techPlanOutdated
            && ['in_progress', 'stale', 'changes_requested', 'in_review'].includes(stage.status) && inputsSatisfied(ctx.route, ctx.dep, stageKey),
          changesPending, pendingTime,
          contract: definition.contract ?? null,
          waitingBranches: waiting,
          impact: {
            opens: dependents.filter((item) => item.opens).map(({ key: itemKey, title }) => ({ key: itemKey, title })),
            willNotify: stage.approvedVersionId ? dependents.filter((item) => item.hasWork).map(({ key: itemKey, title, status }) => ({ key: itemKey, title, status })) : [],
          },
          requests,
          canReopen: owner && (stage.status === 'approved' || stage.status === 'imported' || stage.status === 'skipped'),
          optional: definition.optional?.why ?? null,
          canSkip: owner && Boolean(definition.optional) && !['approved', 'imported', 'skipped', 'in_review'].includes(stage.status) && editableProject(ctx.project.status),
          canImport: Boolean(definition.importHint) && writable,
          canSubmit: (Boolean(assignment) || (policyActive && ctx.viewer.kind === 'member')) && writable && Boolean(stage.currentVersionId) && stage.status !== 'in_review' && !changesPending,
          canRequestChanges: (owner || Boolean(approval.isReviewer)) && stage.status === 'in_review' && editableProject(ctx.project.status),
          approval: { ...approval, canApprove: Boolean(approval.canApprove) && blockingComments === 0 && (review?.uncoveredBlocking.length ?? 0) === 0 && !missingRequired(outputs?.items ?? []).length },
          canOverrideReview: owner && editableProject(ctx.project.status),
          canInvite: owner,
          canSuggest: assignment?.role === 'consultant' && assignment.status === 'active' && !['approved', 'imported'].includes(stage.status),
          reviewNote: stage.reviewNote,
          inputsReady: inputsSatisfied(ctx.route, ctx.dep, stageKey),
        },
        inputs: routeInputs(ctx.route, stageKey).map((input) => ({
          key: input, title: this.core.title(ctx, input), satisfied: isSatisfied(ctx.dep[input]),
          versionNumber: inputs[input]?.versionNumber ?? null, content: inputs[input]?.content ?? null,
        })),
        // Results the owner opened to this specialist beyond the stage's inputs (read-only).
        extraReads: Object.entries(extras).map(([extraKey, value]) => ({ key: extraKey, title: this.core.title(ctx, extraKey as StageKey), versionNumber: value.versionNumber, content: value.content })),
        access: assignment ? { hiddenParts: assignment.scope.hiddenParts, allowDownload: assignment.scope.allowDownload, watermark: assignment.scope.watermark, readDays: assignment.scope.readDays, editMode: assignment.scope.editMode } : null,
        // The mark drawn over the stage screen for a specialist whose owner turned watermarks on.
        watermark: assignment?.scope.watermark ? watermarkLabel((await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } }))?.email ?? userId, new Date()) : null,
        current: current ? {
          id: current.id, versionNumber: current.versionNumber, origin: current.origin, note: current.note, createdAt: current.createdAt,
          content: site ? { checks: site.checks, quality: site.quality ?? null, compiledAt: site.compiledAt, sourceVersionIds: site.sourceVersionIds }
            : definition.artifactType === 'handoff' ? handoffView(current.content as unknown as HandoffArtifact) : current.content,
        } : null,
        review,
        outputs,
        issues: current && definition.artifactType !== 'site' && definition.artifactType !== 'handoff' ? completenessIssues(definition.artifactType, current.content, await this.core.checkContext(ctx, stageKey)) : [],
        versions: versions.map((version) => {
          const run = runs.find((item) => item.id === version.generationRunId);
          return {
            id: version.id, versionNumber: version.versionNumber, origin: version.origin, note: version.note, createdAt: version.createdAt,
            accepted: version.id === stage.approvedVersionId,
            provenance: run ? { provider: run.provider, model: run.model, instruction: instructionText(run.instructionId), targetKey: run.targetKey, rulesApplied: run.ruleIds.length } : null,
          };
        }),
        rules: instructions.filter((item) => item.kind === 'stage_rule' || item.kind === 'project_rule').map((item) => ({ id: item.id, kind: item.kind, status: item.status, text: item.text, createdAt: item.createdAt })),
        ai: {
          level: definition.ai.level, whatItDoes: definition.ai.whatItDoes, instructionExamples: definition.ai.instructionExamples, describeHint: definition.ai.describeHint ?? null,
          configured: Boolean(ai), remainingToday: ai ? await this.core.remainingAiRuns(projectId) : 0,
          budget: assignment ? { limit: assignment.aiBudget, used: assignment.aiUsed } : null,
          month: ctx.viewer.kind === 'member' ? await this.billing.remainingAi(projectId) : null,
          templateAvailable: !ai && (['content', 'design', 'idea', 'process', 'suggestions', 'concept', 'sitemap', 'paths', 'features', 'screens'] as string[]).includes(stageKey),
        },
        options: {
          palettes, fonts, corners, heroLayouts, sectionTypes: sectionTypeLabels,
          ...(definition.artifactType === 'techplan' ? { techplan: { preview: techPlanPreview, outdated: techPlanOutdated } } : {}),
          ...(concept ? { concept } : {}),
          ...(definition.artifactType === 'suggestions' ? { processSteps: await this.suggestedSteps(ctx, current?.content ?? null), estimate: await this.estimateOptions(ctx, projectId) } : {}),
          ...(contracts ? { contracts } : {}),
          ...(roadmap ? { roadmap } : {}),
          ...(testplan ? { testplan } : {}),
          ...(launch ? { launch } : {}),
          ...(moduleStage ? { module: moduleStage } : {}),
          ...(definition.artifactType === 'process' ? { process: { capabilities: capabilitiesFor(ctx.type.key), actorKinds: { client: 'Клиент', business: 'Бизнес', staff: 'Сотрудник', system: 'Сайт или система', external: 'Внешний сервис' }, limits: PROCESS_LIMITS, situations: { version: SITUATIONS_VERSION, items: situationsFor(ctx.type.key) } } } : {}),
          ...(definition.artifactType === 'catalog' ? { catalog: { limits: CATALOG_LIMITS, template: await this.core.acceptedInputs(ctx, stageKey).then(() => inProject(ctx, () => templateCatalog(null))) } } : {}),
          ...(definition.artifactType === 'sitemap' ? { sitemap: { limits: SITEMAP_LIMITS, reservedPaths: RESERVED_PATHS, template: await this.core.acceptedInputs(ctx, stageKey).then((inputs) => inProject(ctx, () => templateSitemap(briefOf(inputs), (inputs.offer?.content as Offer | undefined) ?? null))) } } : {}),
          // «Путь клиента»: where visitors come from, the actions this site can take, and the pages and blocks to pass.
          ...(definition.artifactType === 'paths' ? { paths: await this.core.acceptedInputs(ctx, stageKey).then((inputs) => ({
            limits: PATHS_LIMITS,
            sources: pathSources.map((id) => ({ id, label: PATH_SOURCE_LABELS[id] })),
            actions: pathActions.filter((id) => actionAvailable(id, ctx.type.key)).map((id) => ({ id, label: PATH_ACTION_LABELS[id] })),
            places: [...new Set([...((inputs.sitemap?.content as Sitemap | undefined)?.pages.map((page) => page.title) ?? []), ...Object.values(sectionTypeLabels)])].filter(Boolean).slice(0, 20),
          })) } : {}),
          ...(stageKey === 'content' && ctx.route.includes('sitemap') ? { pages: (await this.core.checkContext(ctx, stageKey)).sitemap?.pages ?? null } : {}),
          // The ТЗ as a document to download, from the version on screen, in the project's language.
          ...(definition.artifactType === 'features' ? { backlogNext: await this.prisma.backlogItem.findMany({ where: { projectId, status: 'next' }, orderBy: { createdAt: 'asc' }, select: { id: true, title: true, details: true, version: true, source: true } }) } : {}),
          // Screens: the names of the records, so the editor shows what each screen's role may do with them (the matrix).
          ...(definition.artifactType === 'screens' ? { screens: { dataNames: dataNames(((await this.core.acceptedInputs(ctx, 'features')).process?.content as BusinessProcess | undefined) ?? null) } } : {}),
          ...(definition.artifactType === 'features' ? { features: { kind: ctx.type.key === 'web_app' ? 'app' : 'site', firstVersionSoftLimit: FIRST_VERSION_SOFT_LIMIT[ctx.type.key === 'web_app' ? 'app' : 'site'], markdown: current ? await this.specDocument(ctx, stageKey, current.content) : null } } : {}),
          // The owner's story from «Расскажите о своём деле» starts the passport until the first version exists.
          // The story from the project wizard starts the conversation and the first draft (on «Цель» only where the route has no idea passport).
          // The idea passport names the project and its type: the type was chosen in the wizard and is shown with the idea.
          ...(definition.artifactType === 'story' ? { story: { name: ctx.project.name, typeTitle: ctx.type.title } } : {}),
          ...((definition.artifactType === 'story' || (definition.artifactType === 'brief' && !ctx.route.includes('story'))) && !stage.currentVersionId ? { brief: { intro: (await this.prisma.project.findUnique({ where: { id: projectId }, select: { summary: true } }))?.summary ?? null } } : {}),
          ...(definition.artifactType === 'schedule' ? { schedule: { template: scheduleTemplate, timezones: TIMEZONES, weekdays: WEEKDAYS, slotSteps: SLOT_STEPS } } : {}),
          ...(stageKey === 'build' ? { technology: (await this.prisma.projectChoice.findUnique({ where: { projectId_cardKey: { projectId, cardKey: 'technologies' } }, select: { optionKey: true } }))?.optionKey ?? null } : {}),
        },
      },
    };
  }

  async saveDraft(userId: string, projectId: string, key: string, input: { content: unknown; baseVersionId: string | null; note?: string }) {
    const ctx = await this.core.load(userId, projectId, 'write', key);
    this.core.assertEditWay(ctx, key, 'manual');
    const stage = this.core.stageOf(ctx, key);
    const definition = definitionOf(key as StageKey);
    if (definition.artifactType === 'site' || definition.artifactType === 'handoff') throw new BadRequestException('STAGE_NOT_EDITABLE');
    if (!canEdit(stage.status)) throw new ConflictException(notEditableCode(stage.status));
    if ((input.baseVersionId ?? null) !== (stage.currentVersionId ?? null)) throw new ConflictException('STAGE_VERSION_CONFLICT');
    let content: unknown;
    if (definition.artifactType === 'techplan') {
      // The plan itself is always computed from the accepted inputs; the owner contributes only notes.
      let notes: string | null = null;
      let design: ArchitectureDesign | null = null;
      try {
        notes = techPlanNotes(input.content);
        // Only an application has a design to edit; a site's architecture stays the platform's.
        design = ctx.type.key === 'web_app' ? techPlanDesign(input.content) : null;
      } catch (error) { validationError(error); }
      if (!inputsSatisfied(ctx.route, ctx.dep, key as StageKey)) throw new ConflictException('STAGE_INPUTS_NOT_ACCEPTED');
      content = await this.core.techPlanFor(ctx, key as StageKey, notes, design);
    } else {
      try { content = inProject(ctx, () => normalizeFor(ctx, definition.artifactType, input.content)); } catch (error) { validationError(error); }
    }
    const base = await this.core.versionContent(stage.currentVersionId);
    const changed = changedKeys(definition.artifactType, base?.content ?? null, content);
    // changedKeys ignores photo choices (they never lock text), so compare whole artifacts to decide whether anything changed.
    if (base && changed.length === 0 && stableStringify(normalizedOrRaw(definition.artifactType, base.content)) === stableStringify(content)) {
      return { data: { versionId: base.id, versionNumber: base.versionNumber, changed: [] } };
    }
    const valid = new Set(lockableKeys(definition.artifactType, content));
    const locked = aiLocksFor(definition.artifactType, [...new Set([...stage.lockedKeys, ...changed])].filter((item) => valid.has(item)));
    const version = await this.prisma.$transaction(async (tx) => {
      const created = await this.core.createVersion(tx, { projectId, stage, artifactType: definition.artifactType, content, origin: 'owner_edit', note: input.note ?? 'Изменено вручную', userId, lockedKeys: locked });
      await this.core.event(tx, projectId, userId, 'stage_draft_saved', key, { versionNumber: created.versionNumber, changed });
      return created;
    });
    await this.worktime.recordAction(userId, projectId, key);
    return { data: { versionId: version.id, versionNumber: version.versionNumber, changed } };
  }

  async setLock(userId: string, projectId: string, key: string, lockKey: string, locked: boolean) {
    const ctx = await this.core.load(userId, projectId, 'write', key);
    const stage = this.core.stageOf(ctx, key);
    const current = await this.core.versionContent(stage.currentVersionId);
    const definition = definitionOf(key as StageKey);
    if (!current || !lockableKeys(definition.artifactType, current.content).includes(lockKey)) throw new NotFoundException('LOCK_KEY_NOT_FOUND');
    const next = locked ? [...new Set([...stage.lockedKeys, lockKey])] : stage.lockedKeys.filter((item) => item !== lockKey);
    await this.prisma.projectStage.update({ where: { id: stage.id }, data: { lockedKeys: next } });
    return { data: { lockedKeys: next } };
  }

  async addRule(userId: string, projectId: string, key: string, input: { text: string; scope: 'stage_rule' | 'project_rule' }) {
    const ctx = await this.core.load(userId, projectId, 'write', key);
    if (input.scope === 'project_rule' && ctx.viewer.kind !== 'member') throw new ForbiddenException('PROJECT_RULE_FORBIDDEN');
    const stage = this.core.stageOf(ctx, key);
    const rule = await this.prisma.$transaction(async (tx) => {
      const created = await tx.stageInstruction.create({ data: { projectId, stageId: stage.id, authorUserId: userId, kind: input.scope, text: input.text }, select: { id: true, kind: true, status: true, text: true, createdAt: true } });
      await this.core.event(tx, projectId, userId, 'rule_added', key, { ruleId: created.id, scope: input.scope });
      return created;
    });
    return { data: rule };
  }

  async setRuleStatus(userId: string, projectId: string, ruleId: string, status: 'active' | 'disabled') {
    await this.core.load(userId, projectId, 'write');
    if (!isUuid(ruleId)) throw new NotFoundException('RULE_NOT_FOUND');
    const updated = await this.prisma.stageInstruction.updateMany({ where: { id: ruleId, projectId, kind: { in: ['stage_rule', 'project_rule'] } }, data: { status } });
    if (updated.count !== 1) throw new NotFoundException('RULE_NOT_FOUND');
    await this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'rule_status_changed', details: { ruleId, status } } });
    return { data: { id: ruleId, status } };
  }

  async restore(userId: string, projectId: string, key: string, versionId: string) {
    const ctx = await this.core.load(userId, projectId, 'write', key);
    this.core.assertEditWay(ctx, key, 'manual');
    const stage = this.core.stageOf(ctx, key);
    const definition = definitionOf(key as StageKey);
    if (definition.artifactType === 'site' || definition.artifactType === 'handoff') throw new BadRequestException('STAGE_NOT_EDITABLE');
    if (!canEdit(stage.status)) throw new ConflictException(notEditableCode(stage.status));
    if (!isUuid(versionId)) throw new NotFoundException('VERSION_NOT_FOUND');
    const source = await this.prisma.stageArtifactVersion.findFirst({ where: { id: versionId, stageId: stage.id }, select: { content: true, versionNumber: true } });
    if (!source) throw new NotFoundException('VERSION_NOT_FOUND');
    const version = await this.prisma.$transaction(async (tx) => {
      const created = await this.core.createVersion(tx, { projectId, stage, artifactType: definition.artifactType, content: source.content, origin: 'restored', note: tr("Возврат к версии {0}", [source.versionNumber]), userId });
      await this.core.event(tx, projectId, userId, 'stage_version_restored', key, { from: source.versionNumber, versionNumber: created.versionNumber });
      return created;
    });
    return { data: { versionId: version.id, versionNumber: version.versionNumber } };
  }

  async importText(userId: string, projectId: string, key: string, source: { text: string } | { fileId: string }) {
    const ctx = await this.core.load(userId, projectId, 'write', key);
    this.core.assertEditWay(ctx, key, 'manual');
    const stage = this.core.stageOf(ctx, key);
    const stageKey = key as StageKey;
    const definition = definitionOf(stageKey);
    if (!definition.importHint) throw new BadRequestException('IMPORT_NOT_SUPPORTED');
    if (!canEdit(stage.status)) throw new ConflictException(notEditableCode(stage.status));
    // A document comes only from the stage's own files: they were scanned for malware when uploaded (fail closed).
    if ('fileId' in source && definition.artifactType !== 'features') throw new BadRequestException('IMPORT_FILE_NOT_SUPPORTED');
    const paragraphs = 'fileId' in source ? await this.stageFileParagraphs(ctx, stage.id, key, source.fileId, userId) : null;
    let content: unknown;
    let found: SpecImport['found'] | null = null;
    try {
      const { sitemap } = await this.core.checkContext(ctx, stageKey);
      content = inProject(ctx, () => {
        if (definition.artifactType === 'features') {
          const parsed = paragraphs ? importSpec(paragraphs) : importSpecText((source as { text: string }).text);
          found = parsed.found;
          return parsed.content;
        }
        const text = (source as { text: string }).text;
        if (definition.artifactType === 'idea') return importIdeaText(text);
        if (definition.artifactType === 'concept') return importConceptText(text);
        if (definition.artifactType === 'suggestions') return normalizeFor(ctx, 'suggestions', importSuggestionsText(text));
        return definition.artifactType === 'story' ? importStoryText(text) : definition.artifactType === 'brief' ? importBriefText(text) : definition.artifactType === 'offer' ? importOfferText(text) : definition.artifactType === 'catalog' ? importCatalogText(text) : importContentText(text, sitemap);
      });
    } catch (error) { validationError(error); }
    const issues = completenessIssues(definition.artifactType, content, await this.core.checkContext(ctx, stageKey));
    // Imported material counts as accepted only when it is complete, its own inputs are accepted and the person importing
    // may accept stages. A specialist's import is a draft like any other: the owner accepts it, and that is when they are paid.
    const complete = issues.length === 0 && inputsSatisfied(ctx.route, ctx.dep, stageKey) && ctx.viewer.kind === 'member' && acceptRoles.has(ctx.role);
    const result = await this.prisma.$transaction(async (tx) => {
      const created = await this.core.createVersion(tx, {
        projectId, stage, artifactType: definition.artifactType, content, origin: 'imported', note: 'Ваши материалы', userId,
        lockedKeys: changedKeys(definition.artifactType, null, content), status: complete ? 'imported' : 'in_progress', accept: complete,
      });
      if (complete) await this.core.writeStatuses(tx, ctx, unlockDependents(ctx.route, { ...ctx.statuses, [stageKey]: 'imported' }));
      await this.core.event(tx, projectId, userId, 'stage_imported', key, { versionNumber: created.versionNumber, complete });
      return created;
    });
    await this.worktime.recordAction(userId, projectId, key);
    return { data: { versionId: result.id, versionNumber: result.versionNumber, status: complete ? 'imported' : 'in_progress', issues, ...(found ? { found } : {}) } };
  }

  /** Paragraphs of a PDF, Word or text file of this stage, read the way «Только анализ» reads documents. */
  private async stageFileParagraphs(ctx: Awaited<ReturnType<JourneyCore['load']>>, stageId: string, key: string, fileId: string, userId: string): Promise<Paragraph[]> {
    const row = /^[0-9a-f-]{36}$/i.test(fileId) ? await this.prisma.stageFile.findFirst({ where: { id: fileId, stageId }, select: { kind: true, data: true, createdByUserId: true } }) : null;
    if (!row) throw new NotFoundException('FILE_NOT_FOUND');
    const assignment = this.core.assignmentFor(ctx, key);
    if (assignment && !assignment.scope.allowDownload && row.createdByUserId !== userId) throw new ForbiddenException('DOWNLOAD_NOT_ALLOWED');
    const bytes = Buffer.from(row.data);
    try {
      if (row.kind === 'pdf') return (await pdfParagraphs(bytes)).paragraphs;
      if (row.kind === 'docx') return docxParagraphs(bytes);
      if (row.kind === 'text') return textParagraphs(bytes.toString('utf8'));
    } catch (error) {
      if (error instanceof DocumentError) throw new UnprocessableEntityException(error.code);
      throw error;
    }
    throw new BadRequestException('IMPORT_FILE_KIND');
  }

  async build(userId: string, projectId: string) {
    const ctx = await this.core.load(userId, projectId, 'write', 'build');
    const stage = this.core.stageOf(ctx, 'build');
    if (!canEdit(stage.status)) throw new ConflictException(notEditableCode(stage.status));
    if (!inputsSatisfied(ctx.route, ctx.dep, 'build')) throw new ConflictException('STAGE_INPUTS_NOT_ACCEPTED');
    if (this.core.waitingBranches(ctx, 'build').length) throw new ConflictException('BRANCHES_NOT_ALIGNED');
    const sources = await this.core.renderSources(ctx, true);
    const renderInput = { ...sources.input, draft: false };
    const pages = renderPages(renderInput);
    const quality = await inProject(ctx, () => qualityReport(this.prisma, projectId, pages));
    const site: SiteArtifact = {
      html: pages[0]!.html, ...(renderInput.sitemap ? { pages } : {}), meta: siteMeta(renderInput), checks: checkSite(renderInput), quality,
      sourceVersionIds: sources.versionIds, compiledAt: new Date().toISOString(),
    };
    const version = await this.prisma.$transaction(async (tx) => {
      const created = await this.core.createVersion(tx, { projectId, stage, artifactType: 'site', content: site, origin: 'compiled', note: 'Сборка из принятых этапов', userId });
      // Checked in a real browser in the background; the result is advisory and does not hold the build.
      await BrowserChecksService.queue(tx, projectId, created.id, userId);
      await this.core.event(tx, projectId, userId, 'site_built', 'build', {
        versionNumber: created.versionNumber, failed: site.checks.filter((check) => check.status === 'failed').map((check) => check.id),
        quality: { status: quality.status, profile: quality.profile, auditVersion: quality.auditVersion, blocking: quality.findings.filter((finding) => finding.blocking).map((finding) => finding.id) },
      });
      return created;
    });
    return { data: { versionId: version.id, versionNumber: version.versionNumber, checks: site.checks, quality } };
  }

  /** Photos belong to the «Структура и тексты» stage: whoever may read or edit that stage may see or change the photo library. */
  async assertImageAccess(userId: string, projectId: string, access: 'read' | 'write') {
    const ctx = await this.core.load(userId, projectId, access, 'content');
    return { projectId: ctx.project.id, ownerUserId: ctx.project.ownerUserId };
  }

  /**
   * Clickable prototype of the web application: the current screens draft (or a given version of «Экраны») with the
   * accepted functions. Pages link to each other by file name, so the same HTML works inside the app and in the package.
   */
  async prototype(userId: string, projectId: string, screenKey: string | null) {
    const ctx = await this.core.load(userId, projectId, 'read', 'screens');
    if (ctx.type.key !== 'web_app') throw new NotFoundException('PREVIEW_NOT_AVAILABLE');
    const stage = this.core.stageOf(ctx, 'screens');
    const current = await this.core.versionContent(stage.currentVersionId);
    if (!current) throw new NotFoundException('PREVIEW_NOT_AVAILABLE');
    const inputs = await this.core.acceptedInputs(ctx, 'screens');
    // The name and what it does: from «Цель» on older applications, from «Идея своими словами» on newer ones.
    const first = ctx.route.includes('goal') ? this.core.stageOf(ctx, 'goal') : ctx.route.includes('story') ? this.core.stageOf(ctx, 'story') : null;
    const firstContent = first ? (await this.core.versionContent(first.approvedVersionId ?? first.currentVersionId))?.content : undefined;
    const brief = first?.stageKey === 'story' ? briefFromStory(firstContent as Story | undefined) : firstContent as Brief | undefined;
    const pages = renderPrototype({ brief: brief ?? null, features: (inputs.features?.content as AppFeatures | undefined) ?? null, screens: current.content as AppScreens, locale: ctx.project.locale });
    const page = pages.find((item) => item.path === `${screenKey}.html`) ?? pages[0];
    return { data: { html: page?.html ?? '', screen: page ? page.path.replace(/\.html$/, '') : null, versionNumber: current.versionNumber, screens: pages.map((item) => ({ key: item.path.replace(/\.html$/, ''), title: item.title })) } };
  }

  /** «Пакет для разработки»: everything a developer needs, built from the accepted stages; no AI and no code is run. */
  async buildHandoff(userId: string, projectId: string) {
    const ctx = await this.core.load(userId, projectId, 'write', 'handoff');
    if (ctx.type.key !== 'web_app') throw new NotFoundException('STAGE_NOT_FOUND');
    const stage = this.core.stageOf(ctx, 'handoff');
    if (!canEdit(stage.status)) throw new ConflictException(notEditableCode(stage.status));
    if (!inputsSatisfied(ctx.route, ctx.dep, 'handoff')) throw new ConflictException('STAGE_INPUTS_NOT_ACCEPTED');
    const inputs = await this.core.acceptedInputs(ctx, 'handoff');
    // Decisions the owner made (choice cards); a card not decided yet is not written as if it were.
    const chosen = await this.prisma.projectChoice.findMany({ where: { projectId }, select: { cardKey: true, optionKey: true, reason: true } });
    const decisions = (['technologies', 'deployment', 'domain', 'code_hosting'] as const).flatMap((key) => {
      const choice = chosen.find((item) => item.cardKey === key);
      const card = cardFor(key, ctx.type.key);
      const option = choice ? card.options.find((item) => item.key === choice.optionKey) : undefined;
      return option ? [{ question: tr(card.question), answer: tr(option.title), summary: tr(option.summary), reason: choice!.reason }] : [];
    });
    const artifact = buildHandoffPackage({ decisions,
      brief: briefOf(inputs), process: (inputs.process?.content as BusinessProcess | undefined) ?? null,
      features: inputs.features!.content as AppFeatures, screens: inputs.screens!.content as AppScreens, plan: inputs.techplan!.content as TechPlan,
      contracts: (inputs.contracts?.content as Contracts | undefined) ?? null, roadmap: (inputs.roadmap?.content as Roadmap | undefined) ?? null, testplan: (inputs.testplan?.content as TestPlan | undefined) ?? null, locale: ctx.project.locale, sourceVersionIds: Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, value.versionId])),
    });
    const version = await this.prisma.$transaction(async (tx) => {
      const created = await this.core.createVersion(tx, { projectId, stage, artifactType: 'handoff', content: artifact, origin: 'compiled', note: 'Пакет из принятых этапов', userId });
      await this.core.event(tx, projectId, userId, 'handoff_built', 'handoff', { versionNumber: created.versionNumber, failed: artifact.checks.filter((check) => check.status === 'failed').map((check) => check.id), files: artifact.files.length });
      return created;
    });
    return { data: { versionId: version.id, versionNumber: version.versionNumber, checks: artifact.checks } };
  }

  /** Files of the current package version, so the owner can read the specification before accepting it. */
  async handoffFiles(userId: string, projectId: string) {
    const ctx = await this.core.load(userId, projectId, 'read', 'handoff');
    if (ctx.type.key !== 'web_app') throw new NotFoundException('STAGE_NOT_FOUND');
    const version = await this.core.versionContent(this.core.stageOf(ctx, 'handoff').currentVersionId);
    if (!version) throw new NotFoundException('VERSION_NOT_FOUND');
    const pack = version.content as unknown as HandoffArtifact;
    return { data: { versionNumber: version.versionNumber, files: pack.files } };
  }

  async preview(userId: string, projectId: string, versionId: string | null, pagePath: string | null = null) {
    const ctx = await this.core.load(userId, projectId, 'read');
    const own = ctx.viewer.kind === 'specialist' ? ctx.viewer.assignments.map((item) => item.stageKey) : undefined;
    // A preview shows the page texts, so specialists see it only when their stage works with them.
    if (own && !own.some((key) => ['content', 'design', 'build'].includes(key))) throw new NotFoundException('PREVIEW_NOT_AVAILABLE');
    if (versionId) {
      if (own && !own.includes('build')) throw new NotFoundException('VERSION_NOT_FOUND');
      const build = this.core.stageOf(ctx, 'build');
      if (!isUuid(versionId)) throw new NotFoundException('VERSION_NOT_FOUND');
      const version = await this.prisma.stageArtifactVersion.findFirst({ where: { id: versionId, stageId: build.id }, select: { content: true, versionNumber: true } });
      if (!version) throw new NotFoundException('VERSION_NOT_FOUND');
      const built = version.content as unknown as SiteArtifact;
      const page = built.pages?.find((item) => item.path === pagePath) ?? null;
      return { data: { html: await this.core.inline(projectId, page?.html ?? built.html), draft: false, versionNumber: version.versionNumber, pages: (built.pages ?? []).map(({ path, title }) => ({ path, title })) } };
    }
    const hidden = ctx.viewer.kind === 'specialist' ? [...new Set(ctx.viewer.assignments.flatMap((item) => item.scope.hiddenParts))] : [];
    const sources = await this.core.renderSources(ctx, false, own, hidden);
    const map = sources.input.sitemap;
    const page = map?.pages.find((item) => item.path === pagePath) ?? null;
    return { data: { html: await this.core.inline(projectId, renderSite(sources.input, page?.key ?? null)), draft: true, versionNumber: null, pages: (map?.pages ?? []).map(({ path, title }) => ({ path, title })) } };
  }

  async accept(userId: string, projectId: string, key: string, versionId: string) {
    const ctx = await this.core.load(userId, projectId, 'accept', key);
    const stage = this.core.stageOf(ctx, key);
    // With an approval policy the stage is accepted by the reviewers' approvals, not by one person.
    if (readPolicy((await this.approvalRow(stage.id)).approvalPolicy)) throw new ConflictException('APPROVAL_POLICY_ACTIVE');
    const version = await this.acceptChecks(ctx, key, versionId);
    const notices = await this.prisma.$transaction((tx) => this.applyAccept(tx, ctx, key, versionId, version, userId, null));
    await this.afterAccept(ctx, key, notices);
    return this.journey(userId, projectId);
  }

  /** Everything that must hold before a version becomes the accepted result; shared by «accept» and the last approval. */
  private async acceptChecks(ctx: Awaited<ReturnType<JourneyCore['load']>>, key: string, versionId: string) {
    const stage = this.core.stageOf(ctx, key);
    const stageKey = key as StageKey;
    const definition = definitionOf(stageKey);
    if (!['in_progress', 'stale', 'changes_requested', 'in_review'].includes(stage.status)) throw new ConflictException('STAGE_NOT_ACCEPTABLE');
    if (stage.currentVersionId !== versionId) throw new ConflictException('STAGE_VERSION_CONFLICT');
    // A blocker raised to an earlier stage holds this one until it is answered, rejected or fixed there.
    if (await this.prisma.changeProposal.count({ where: { fromStageId: stage.id, blocking: true, status: { in: [...UNSETTLED_REQUESTS] } } })) throw new ConflictException('STAGE_BLOCKED_BY_REQUEST');
    if (ctx.openNotices.some((notice) => notice.targetKey === stageKey)) throw new ConflictException('CHANGE_NOTICE_OPEN');
    if (this.core.waitingBranches(ctx, stageKey).length) throw new ConflictException('BRANCHES_NOT_ALIGNED');
    if (!inputsSatisfied(ctx.route, ctx.dep, stageKey)) throw new ConflictException('STAGE_INPUTS_NOT_ACCEPTED');
    // A blocking remark is resolved before the stage moves on.
    if (await CommentsService.openBlocking(this.prisma, stage.id)) throw new ConflictException('BLOCKING_COMMENTS_OPEN');
    const version = await this.core.versionContent(versionId);
    if (!version) throw new NotFoundException('VERSION_NOT_FOUND');
    if (definition.artifactType === 'techplan' && !sameTechPlan(await this.core.techPlanFor(ctx, stageKey, null, techPlanDesignOf(version.content)), version.content as unknown as TechPlan)) throw new ConflictException('TECHPLAN_OUTDATED');
    if (definition.artifactType === 'handoff') {
      const pack = version.content as unknown as HandoffArtifact;
      if (pack.checks.some((check) => check.required && check.status === 'failed')) throw new UnprocessableEntityException('REQUIRED_CHECKS_FAILED');
      const inputs = await this.core.acceptedInputs(ctx, stageKey);
      const current = Object.fromEntries(Object.entries(inputs).map(([inputKey, value]) => [inputKey, value.versionId]));
      if (stableStringify(current) !== stableStringify(pack.sourceVersionIds)) throw new ConflictException('BUILD_OUTDATED');
    } else if (definition.artifactType === 'site') {
      const site = version.content as unknown as SiteArtifact;
      if (site.checks.some((check) => check.required && check.status === 'failed')) throw new UnprocessableEntityException('REQUIRED_CHECKS_FAILED');
      // Builds made before the release gate have no quality report: they are built again rather than let through unchecked.
      if (!site.quality) throw new ConflictException('BUILD_NOT_QUALITY_CHECKED');
      if (site.quality.status === 'failed') throw new UnprocessableEntityException('QUALITY_GATE_FAILED');
      await assertBrowserGate(this.prisma, version.id, site.quality.browserRule);
      const sources = await this.core.renderSources(ctx, true);
      if (stableStringify(sources.versionIds) !== stableStringify(site.sourceVersionIds)) throw new ConflictException('BUILD_OUTDATED');
    } else {
      const issues = completenessIssues(definition.artifactType, version.content, await this.core.checkContext(ctx, key as StageKey));
      if (issues.length) throw new UnprocessableEntityException(`STAGE_INCOMPLETE:${issues.map((issue) => issue.key).join(',')}`);
      // What the next stages need from this one: every required item of the hand-over list.
      const missing = missingRequired(stageOutputs(definition.artifactType, version.content, await this.core.checkContext(ctx, key as StageKey)));
      if (missing.length) throw new UnprocessableEntityException(`STAGE_OUTPUTS_MISSING:${missing.map((item) => item.key).join(',')}`);
      // An accepted module enters the main line of code: one that cannot be merged cleanly is not accepted, whatever is
      // explained — it is brought up to the main line first («Согласовать с основной линией»).
      if (isModuleStageKey(stageKey) && ctx.type.key === 'web_app') {
        const preview = await mergePreview(this.prisma, { projectId: ctx.project.id, moduleKey: moduleKeyOf(stageKey)!, moduleName: this.core.title(ctx, stageKey) });
        if (preview.state === 'conflict' || preview.state === 'markers') throw new ConflictException('MODULE_MERGE_CONFLICT');
      }
      // The quality review: each blocking finding is fixed or explained by the owner for this very version.
      await this.review.assertPasses(ctx, stageKey, stage.id, version);
    }
    return version;
  }

  private async applyAccept(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0], ctx: Awaited<ReturnType<JourneyCore['load']>>, key: string, versionId: string,
    version: { versionNumber: number; content: unknown; id: string }, userId: string, approvals: { count: number; policy: ApprovalPolicy } | null,
  ) {
    const stage = this.core.stageOf(ctx, key);
    const stageKey = key as StageKey;
    // The guarded update locks the stage row: a second «accept» (double click, two tabs) waits and then finds nothing to
    // change, so payments and change notices are created once.
    const moved = await tx.projectStage.updateMany({
      where: { id: stage.id, status: { in: ['in_progress', 'stale', 'changes_requested', 'in_review'] }, currentVersionId: versionId },
      data: { status: 'approved', approvedVersionId: versionId, approvedAt: new Date(), approvedByUserId: userId, reviewNote: null },
    });
    if (moved.count !== 1) throw new ConflictException('STAGE_VERSION_CONFLICT');
    // What paid specialists are owed is fixed at acceptance: the fixed price, or approved minutes × rate within the limit.
    await this.worktime.paymentsOnAccept(tx, stage.id, version.versionNumber);
    // Specialists keep read access for the period the owner set (7 days unless changed); writing and AI use stop now.
    const finishing = await tx.stageAssignment.findMany({ where: { stageId: stage.id, status: 'active' }, select: { id: true, readDays: true } });
    const doneAt = new Date();
    for (const row of finishing) {
      await tx.stageAssignment.update({ where: { id: row.id }, data: { status: 'completed', completedAt: doneAt, readUntil: new Date(doneAt.getTime() + row.readDays * 86_400_000) } });
    }
    const completed = { count: finishing.length };
    if (completed.count) await this.core.event(tx, ctx.project.id, userId, 'assignments_completed', key, { count: completed.count });
    await this.core.writeStatuses(tx, { project: ctx.project, statuses: { ...ctx.statuses, [stageKey]: 'approved' } }, unlockDependents(ctx.route, { ...ctx.statuses, [stageKey]: 'approved' }));
    await this.core.event(tx, ctx.project.id, userId, 'stage_accepted', key, { versionNumber: version.versionNumber, ...(approvals ? { approvals: approvals.count, policy: approvals.policy } : {}) });
    // Module branches: the accepted module's code becomes a new version of the main line (checked by the platform next).
    if (isModuleStageKey(stageKey) && ctx.type.key === 'web_app') {
      try {
        await mergeIntoMainLine(tx, { projectId: ctx.project.id, moduleKey: moduleKeyOf(stageKey)!, moduleName: this.core.title(ctx, stageKey), userId });
      } catch (error) {
        if ((error as { code?: string }).code === 'MODULE_MERGE_CONFLICT') throw new ConflictException('MODULE_MERGE_CONFLICT');
        throw error;
      }
    }
    const notices = await this.changes.createChangeNotices(tx, ctx, stageKey, stage.approvedVersionId, version as never, userId);
    // An accepted plan of an application creates its module stages (§4.9); a new plan version adds, renames or sets them
    // aside. After the notices: a module set aside has nothing to decide about the new plan.
    if (stageKey === 'roadmap' && ctx.type.key === 'web_app') {
      // The plan's promise: its finish from today. People are told when the work moves it later (plan-schedule.service).
      await setPlanBaseline(tx, { projectId: ctx.project.id, plan: version.content as Roadmap, planVersion: version.versionNumber });
      const synced = await syncModuleStages(tx, { projectId: ctx.project.id, userId, roadmap: version.content as Roadmap, typeStages: knownStagesOf(ctx.type), stages: ctx.stages, statuses: { ...ctx.dep, roadmap: 'approved' }, definitionVersion: moduleStageDefinition.version });
      const gone = new Set([...synced.removed, ...synced.setAside].map((moduleKey) => `m_${moduleKey}`));
      return notices.filter((notice: { targetKey: StageKey }) => !gone.has(notice.targetKey));
    }
    return notices;
  }

  private async backfillModuleStages(ctx: Awaited<ReturnType<JourneyCore['load']>>, userId: string): Promise<boolean> {
    if (ctx.type.key !== 'web_app' || !ctx.route.includes('roadmap') || ctx.stages.some((stage) => isModuleStageKey(stage.stageKey)) || !editableProject(ctx.project.status)) return false;
    const roadmap = this.core.stageOf(ctx, 'roadmap');
    if (!roadmap.approvedVersionId) return false;
    const content = (await this.core.versionContent(roadmap.approvedVersionId))?.content as Roadmap | undefined;
    if (!content?.modules?.length) return false;
    return this.prisma.$transaction(async (tx) => {
      // Two first openings at the same moment: the second finds the stages already made (the sync takes the same lock).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`module-stages:${ctx.project.id}`}))`;
      if (await tx.projectStage.count({ where: { projectId: ctx.project.id, stageKey: { startsWith: 'm_' } } })) return true;
      const result = await syncModuleStages(tx, { projectId: ctx.project.id, userId, roadmap: content, typeStages: knownStagesOf(ctx.type), stages: ctx.stages, statuses: ctx.dep, definitionVersion: moduleStageDefinition.version });
      return result.created.length > 0;
    });
  }

  private async afterAccept(ctx: Awaited<ReturnType<JourneyCore['load']>>, key: string, notices: Array<{ targetKey: StageKey }>) {
    const definition = definitionOf(key as StageKey);
    // Requests to change this stage were taken on and the stage is accepted again: they are resolved, their authors told.
    const stage = this.core.stageOf(ctx, key);
    const resolved = await this.prisma.changeProposal.findMany({ where: { targetStageId: stage.id, status: 'accepted' }, select: { id: true, authorUserId: true, fromStage: { select: { stageKey: true } } } });
    if (resolved.length) {
      const accepted = await this.prisma.projectStage.findUnique({ where: { id: stage.id }, select: { approvedVersionId: true } });
      await this.prisma.changeProposal.updateMany({ where: { id: { in: resolved.map((row) => row.id) }, status: 'accepted' }, data: { status: 'resolved', resolvedVersionId: accepted?.approvedVersionId ?? null } });
      for (const row of resolved) {
        await this.core.event(this.prisma, ctx.project.id, ctx.project.ownerUserId, 'change_request_resolved', key, { proposalId: row.id, fromStageKey: row.fromStage.stageKey });
        void this.core.notifyUser(row.authorUserId, () => tr('Этап «{0}» исправлен по вашему запросу и принят. Проверьте свой этап «{1}»: он теперь опирается на новую версию.', [tr(definition.title), tr(definitionOf(row.fromStage.stageKey as StageKey)?.title ?? row.fromStage.stageKey)])).catch(() => undefined);
      }
    }
    for (const notice of notices) await this.changes.notifyChange(ctx, notice.targetKey, () => tr("В проекте «{0}» изменился этап «{1}», на котором построен этап «{2}». Посмотрите, что изменилось, и решите: принять или обсудить. {3}", [ctx.project.name, tr(this.core.title(ctx, key as StageKey)), tr(this.core.title(ctx, notice.targetKey)), this.core.stageLink(ctx.project.id, notice.targetKey)]).trim(), 'target');
  }

  private approvalRow(stageId: string) {
    return this.prisma.projectStage.findUniqueOrThrow({ where: { id: stageId }, select: { approvalPolicy: true, approvalRound: true } });
  }

  private async teamRoles(projectId: string): Promise<Map<string, string>> {
    const rows = await this.prisma.projectMember.findMany({ where: { projectId, status: 'active' }, select: { userId: true, role: true } });
    return new Map(rows.map((row) => [row.userId, row.role]));
  }

  /** The approval picture of the current version for the stage screen. */
  async approvalView(ctx: Awaited<ReturnType<JourneyCore['load']>>, userId: string, key: string, current: { id: string; createdByUserId: string } | null) {
    const stage = this.core.stageOf(ctx, key);
    const row = await this.approvalRow(stage.id);
    const policy = readPolicy(row.approvalPolicy);
    const members = await this.teamRoles(ctx.project.id);
    const people = await this.prisma.user.findMany({ where: { id: { in: [...members.keys()] } }, select: { id: true, name: true, email: true } });
    const managing = ctx.viewer.kind === 'member' && acceptRoles.has(ctx.role);
    const nameOf = (id: string) => { const person = people.find((item) => item.id === id); return person?.name || (managing ? person?.email : null) || tr('Участник'); };
    const candidates = managing ? [...members.entries()].filter(([, role]) => APPROVER_ROLES.has(role)).map(([id, role]) => ({ userId: id, name: nameOf(id), role })) : [];
    if (!policy) return { policy: null, policyText: null, candidates, canEditPolicy: managing && editableProject(ctx.project.status) };
    const approvals = current ? await this.prisma.stageApproval.findMany({ where: { stageId: stage.id, versionId: current.id, round: row.approvalRound }, orderBy: { createdAt: 'asc' }, select: { userId: true, comment: true, createdAt: true } }) : [];
    const state = approvalState(policy, members, approvals.map((item) => item.userId), current?.createdByUserId ?? null);
    const blocker = current ? approveBlocker(policy, members, userId, current.createdByUserId, approvals.map((item) => item.userId)) : 'NO_VERSION';
    const open = ['in_review'].includes(stage.status) && editableProject(ctx.project.status);
    return {
      policy, policyText: policyText(policy, nameOf), candidates, canEditPolicy: managing && editableProject(ctx.project.status),
      reviewers: policy.reviewers.map((id) => ({ userId: id, name: nameOf(id), approved: state.approvedBy.includes(id), active: state.eligible.includes(id), author: id === current?.createdByUserId })),
      approvals: approvals.filter((item) => state.approvedBy.includes(item.userId)).map((item) => ({ name: nameOf(item.userId), comment: item.comment, createdAt: item.createdAt })),
      approved: state.approvedBy.length, required: state.required, broken: state.broken, next: state.next ? nameOf(state.next) : null,
      canApprove: open && !blocker && !state.broken, approveBlocker: open ? blocker : 'STAGE_NOT_IN_REVIEW',
      isReviewer: policy.reviewers.includes(userId),
    };
  }

  /** Owner or manager sets who approves this stage; any earlier approvals stop counting. Null — back to «I accept myself». */
  async setApprovalPolicy(userId: string, projectId: string, key: string, input: { mode: unknown; reviewers: unknown; quorum: unknown; authorMayApprove: unknown; order?: unknown } | null) {
    const ctx = await this.core.load(userId, projectId, 'accept', key);
    if (!editableProject(ctx.project.status)) throw new ConflictException('PROJECT_NOT_ACTIVE');
    const stage = this.core.stageOf(ctx, key);
    let policy: ApprovalPolicy | null = null;
    if (input) {
      const checked = checkPolicy(input, await this.teamRoles(projectId));
      if (typeof checked === 'string') throw new BadRequestException(checked);
      policy = checked;
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.projectStage.update({ where: { id: stage.id }, data: { approvalPolicy: policy ?? Prisma.DbNull, approvalRound: { increment: 1 } } });
      await this.core.event(tx, projectId, userId, 'approval_policy_changed', key, { policy });
    });
    if (policy && stage.status === 'in_review') await this.notifyReviewers(ctx, key, policy, userId, [], stage.currentVersionId ? (await this.prisma.stageArtifactVersion.findUnique({ where: { id: stage.currentVersionId }, select: { createdByUserId: true } }))?.createdByUserId ?? null : null);
    return this.stage(userId, projectId, key);
  }

  /** A reviewer approves the current version. When the policy is met, the stage is accepted in the same step. */
  async approve(userId: string, projectId: string, key: string, versionId: string, comment: string | null) {
    const ctx = await this.core.load(userId, projectId, 'read', key);
    if (ctx.viewer.kind !== 'member') throw new ForbiddenException('NOT_A_REVIEWER');
    if (!editableProject(ctx.project.status)) throw new ConflictException('PROJECT_NOT_ACTIVE');
    const stage = this.core.stageOf(ctx, key);
    if (stage.status !== 'in_review') throw new ConflictException('STAGE_NOT_IN_REVIEW');
    const version = await this.acceptChecks(ctx, key, versionId);
    const author = await this.prisma.stageArtifactVersion.findUniqueOrThrow({ where: { id: versionId }, select: { createdByUserId: true } });
    let accepted = false;
    const notices = await this.prisma.$transaction(async (tx) => {
      // One reviewer at a time per stage: the count after this approval is exact, so the stage is accepted exactly once.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${stage.id}))`;
      const row = await tx.projectStage.findUniqueOrThrow({ where: { id: stage.id }, select: { approvalPolicy: true, approvalRound: true, status: true, currentVersionId: true } });
      const policy = readPolicy(row.approvalPolicy);
      if (!policy) throw new ConflictException('NO_APPROVAL_POLICY');
      if (row.status !== 'in_review' || row.currentVersionId !== versionId) throw new ConflictException('STAGE_VERSION_CONFLICT');
      const members = await this.teamRoles(projectId);
      const given = await tx.stageApproval.findMany({ where: { stageId: stage.id, versionId, round: row.approvalRound }, select: { userId: true } });
      const blocker = approveBlocker(policy, members, userId, author.createdByUserId, given.map((item) => item.userId));
      if (blocker) throw new ConflictException(blocker);
      await tx.stageApproval.create({ data: { projectId, stageId: stage.id, versionId, round: row.approvalRound, userId, comment, policy } });
      await this.core.event(tx, projectId, userId, 'stage_approval_given', key, { versionNumber: version.versionNumber });
      const state = approvalState(policy, members, [...given.map((item) => item.userId), userId], author.createdByUserId);
      if (state.broken) throw new ConflictException('APPROVAL_POLICY_BROKEN');
      if (!state.met) return [];
      accepted = true;
      return this.applyAccept(tx, ctx, key, versionId, version, userId, { count: state.approvedBy.length, policy });
    });
    const title = this.core.title(ctx, key as StageKey);
    const approver = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
    const who = approver?.name || approver?.email || '';
    if (accepted) {
      await this.afterAccept(ctx, key, notices);
      await this.core.notifyUser(ctx.project.ownerUserId, () => tr("Этап «{0}» в проекте «{1}» принят: набраны все нужные одобрения. {2}", [tr(title), ctx.project.name, this.core.stageLink(projectId, key)]).trim()).catch(() => undefined);
    } else {
      const row = await this.approvalRow(stage.id);
      const policy = readPolicy(row.approvalPolicy);
      if (policy?.order === 'sequential') {
        const given = await this.prisma.stageApproval.findMany({ where: { stageId: stage.id, versionId, round: row.approvalRound }, select: { userId: true } });
        await this.notifyReviewers(ctx, key, policy, userId, given.map((item) => item.userId), author.createdByUserId);
      }
    }
    if (!accepted && ctx.project.ownerUserId !== userId) {
      await this.core.notifyUser(ctx.project.ownerUserId, () => tr("{0} одобрил(а) этап «{1}» в проекте «{2}». {3}", [who, tr(title), ctx.project.name, this.core.stageLink(projectId, key)]).trim()).catch(() => undefined);
    }
    return this.stage(userId, projectId, key);
  }

  /** Parallel review tells every reviewer; sequential only the one whose turn it is. */
  private async notifyReviewers(ctx: Awaited<ReturnType<JourneyCore['load']>>, key: string, policy: ApprovalPolicy, exceptUserId: string, approvals: string[] = [], authorId: string | null = null) {
    const title = this.core.title(ctx, key as StageKey);
    const targets = policy.order === 'sequential'
      ? [approvalState(policy, await this.teamRoles(ctx.project.id), approvals, authorId).next].filter((id): id is string => Boolean(id))
      : policy.reviewers;
    for (const id of targets) {
      if (id === exceptUserId) continue;
      await this.core.notifyUser(id, () => tr("Этап «{0}» в проекте «{1}» ждёт вашей проверки. {2}", [tr(title), ctx.project.name, this.core.stageLink(ctx.project.id, key)]).trim()).catch(() => undefined);
    }
  }


  async reopen(userId: string, projectId: string, key: string) {
    const ctx = await this.core.load(userId, projectId, 'accept', key);
    const stage = this.core.stageOf(ctx, key);
    if (stage.status !== 'approved' && stage.status !== 'imported' && stage.status !== 'skipped') throw new ConflictException('STAGE_NOT_ACCEPTED');
    // A skipped stage taken up again starts where it was left: with its draft if there is one.
    const next = stage.status === 'skipped' ? { ...ctx.statuses, [key]: stage.currentVersionId ? 'in_progress' as const : 'ready' as const } : reopenStage(ctx.statuses, key as StageKey);
    await this.prisma.$transaction(async (tx) => {
      await this.core.writeStatuses(tx, ctx, next);
      if (stage.status === 'skipped') await tx.projectStage.update({ where: { id: stage.id }, data: { reviewNote: null } });
      await this.core.event(tx, projectId, userId, 'stage_reopened', key, {});
    });
    return this.journey(userId, projectId);
  }

  /**
   * An optional stage skipped by the owner or a manager with a written reason (kept as the stage note and in the
   * activity log). The stages after it go on without it; it can be taken up again with reopen.
   */
  /**
   * The concept document as this viewer may see it: assembled from the inputs they see (a specialist gets hidden parts
   * replaced) and the owner's parts of the given version, or a blank draft before there is one.
   */
  /**
   * What the contracts editor needs: the first draft from the accepted architecture and ТЗ (also for «Собрать заново»), the
   * names it refers to, and the files the current version turns into, so the owner reads what the developer gets.
   */
  /** The test plan editor: the platform's draft, what cases can refer to, the document, and results once approved. */
  private async testPlanView(ctx: Awaited<ReturnType<JourneyCore['load']>>, key: StageKey, content: unknown) {
    const satisfied = inputsSatisfied(ctx.route, ctx.dep, key);
    const inputs = satisfied ? await this.core.acceptedInputs(ctx, key) : {};
    const features = (inputs.features?.content as AppFeatures | undefined) ?? null;
    const contracts = (inputs.contracts?.content as Contracts | undefined) ?? null;
    const roadmap = (inputs.roadmap?.content as Roadmap | undefined) ?? null;
    const process = (inputs.process?.content as BusinessProcess | undefined) ?? null;
    const design = techPlanDesignOf(inputs.techplan?.content);
    const template = features ? inProject(ctx, () => templateTestPlan({ features, contracts, design, roadmap, process })) : null;
    let current: TestPlan | null = null;
    try { current = content ? normalizeTestPlan(content) : null; } catch { current = null; }
    const stage = this.core.stageOf(ctx, key);
    const approved = stage.approvedVersionId ? await this.core.versionContent(stage.approvedVersionId) : null;
    // A result recorded against an older plan version is shown as stale: the case may have changed since.
    const results = approved ? (await this.prisma.planCaseResult.findMany({ where: { projectId: ctx.project.id }, select: { caseKey: true, status: true, note: true, planVersion: true, source: true } }))
      .map((row) => ({ ...row, stale: row.planVersion !== approved.versionNumber })) : [];
    return {
      template, limits: TESTPLAN_LIMITS, classes: CASE_CLASSES, methods: CASE_METHODS, missing: satisfied ? null : 'inputs',
      markdown: current ? inProject(ctx, () => testPlanMarkdown(current!, features)) : null,
      roles: features?.roles.map((role) => ({ key: role.key, name: role.name })) ?? [],
      features: features?.features.map((feature) => ({ key: feature.key, title: feature.title, priority: feature.priority })) ?? [],
      tasks: roadmap?.modules.flatMap((module) => module.tasks.map((task) => ({ key: task.key, title: task.title, module: module.name }))) ?? [],
      threats: design?.threats.map((threat) => ({ key: threat.key, how: threat.how })) ?? [],
      approved: Boolean(stage.approvedVersionId), results,
    };
  }

  /** The plan editor: the platform's first plan from the accepted contracts, ТЗ and schema, and the plan as a document. */
  /** A module stage's page: the module as the plan describes it, the modules it rests on, and what is true now. */
  private async moduleView(ctx: Awaited<ReturnType<JourneyCore['load']>>, key: StageKey) {
    const moduleKey = moduleKeyOf(key)!;
    const inputs = await this.core.acceptedInputs(ctx, key);
    const roadmap = (inputs.roadmap?.content as Roadmap | undefined) ?? null;
    const module = roadmap?.modules.find((item) => item.key === moduleKey) ?? null;
    const facts = await this.core.moduleFactsFor(ctx, key);
    const schedule = roadmap ? scheduleOf(roadmap) : null;
    const stageOfModule = (other: string) => ctx.stages.find((stage) => stage.stageKey === `m_${other}`) ?? null;
    return {
      key: moduleKey, name: module?.name ?? this.core.title(ctx, key), summary: module?.summary ?? '', executor: module?.executor ?? null,
      critical: schedule?.criticalPath.includes(moduleKey) ?? false, hours: module?.tasks.reduce((sum, task) => sum + task.hours, 0) ?? 0,
      removed: this.core.stageOf(ctx, key).reviewNote === MODULE_REMOVED_NOTE || !module,
      // The modules this one rests on: their contracts are fixed, their code is not changed from here.
      dependsOn: (module?.dependsOn ?? []).map((other) => {
        const row = stageOfModule(other);
        return { key: other, name: roadmap?.modules.find((item) => item.key === other)?.name ?? other, stageKey: row ? row.stageKey : null, status: row?.status ?? null };
      }),
      usedBy: (roadmap?.modules ?? []).filter((item) => item.dependsOn.includes(moduleKey)).map((item) => ({ key: item.key, name: item.name, stageKey: stageOfModule(item.key)?.stageKey ?? null })),
      facts,
    };
  }

  private async roadmapView(ctx: Awaited<ReturnType<JourneyCore['load']>>, key: StageKey, content: unknown) {
    const satisfied = inputsSatisfied(ctx.route, ctx.dep, key);
    const inputs = satisfied ? await this.core.acceptedInputs(ctx, key) : {};
    const features = (inputs.features?.content as AppFeatures | undefined) ?? null;
    const contracts = (inputs.contracts?.content as Contracts | undefined) ?? null;
    const design = techPlanDesignOf(inputs.techplan?.content);
    const idea = (inputs.idea?.content as IdeaReview | undefined) ?? null;
    // On the developer's own stack («Технологии») every module is a specialist's: the AI agent does not write that code.
    const stack = (await this.prisma.projectChoice.findUnique({ where: { projectId_cardKey: { projectId: ctx.project.id, cardKey: 'technologies' } }, select: { optionKey: true } }))?.optionKey ?? null;
    const drafted = features && contracts ? inProject(ctx, () => templateRoadmap({ contracts, features, design, idea })) : null;
    const template = drafted && stack === 'developer' ? { ...drafted, modules: drafted.modules.map((module) => ({ ...module, executor: 'specialist' as const })) } : drafted;
    let current: Roadmap | null = null;
    try { current = content ? normalizeRoadmap(content) : null; } catch { current = null; }
    return {
      template, limits: ROADMAP_LIMITS, executors: EXECUTORS, missing: satisfied ? null : 'inputs', stack,
      markdown: current ? inProject(ctx, () => roadmapMarkdown(current!, features)) : null,
      features: features?.features.map((feature) => ({ key: feature.key, title: feature.title, priority: feature.priority })) ?? [],
      contractModules: contracts?.modules.map((module) => ({ key: module.key, name: module.name })) ?? [],
      approved: Boolean(this.core.stageOf(ctx, key).approvedVersionId),
    };
  }

  private async contractsView(ctx: Awaited<ReturnType<JourneyCore['load']>>, key: StageKey, content: unknown) {
    const satisfied = inputsSatisfied(ctx.route, ctx.dep, key);
    const context = satisfied ? await this.core.checkContext(ctx, key) : { sitemap: null };
    const design = context.design ?? null;
    const features = context.features ?? null;
    const template = design && features ? inProject(ctx, () => templateContracts({ design, features, process: context.process ?? null })) : null;
    let current: Contracts | null = null;
    try { current = content ? normalizeContracts(content) : null; } catch { current = null; }
    const files = current && design && features ? inProject(ctx, () => [
      { name: 'openapi.yaml', mimeType: 'application/yaml', content: contractsOpenApi(ctx.project.name, current!, design, features) },
      { name: 'schema.sql', mimeType: 'application/sql', content: contractsMigration(design) },
      { name: 'contracts.md', mimeType: 'text/markdown', content: contractsMarkdown(current!, features) },
    ]) : [];
    return {
      template, files, limits: CONTRACT_LIMITS, methods: METHODS, channels: CHANNELS,
      missing: !satisfied ? 'inputs' : !design ? 'design' : null,
      roles: features?.roles.map((role) => ({ key: role.key, name: role.name })) ?? [],
      features: features?.features.map((feature) => ({ key: feature.key, title: feature.title, priority: feature.priority })) ?? [],
      entities: design ? expandedSchema(design.schema).map((entity) => ({ key: entity.key, name: entity.name, junction: entity.junction })) : [],
      access: features?.access ?? [], services: features?.services.map((service) => service.name) ?? [],
    };
  }

  private async conceptView(ctx: Awaited<ReturnType<JourneyCore['load']>>, key: StageKey, content: unknown) {
    const inputs = await this.core.viewInputs(ctx, key);
    const seen = <T>(stage: string) => (inputs[stage]?.content as T | undefined) ?? null;
    const conceptInputs: ConceptInputs = {
      brief: briefOf(inputs), idea: seen<IdeaReview>('idea'), process: seen<BusinessProcess>('process'), suggestions: seen<Suggestions>('suggestions'),
      skipped: ctx.stages.filter((row) => row.status === 'skipped').map((row) => row.stageKey),
    };
    const owner = content ? normalizedOrRaw('concept', content) as Concept : normalizeConcept({});
    const document = inProject(ctx, () => conceptDocument(conceptInputs, owner, ctx.project.name));
    return { ...document, inputs: { process: conceptInputs.process } };
  }

  /**
   * The concept as the shared link shows it: the current saved version, built as the project owner sees it. null when
   * the project has no concept stage or nothing is saved yet.
   */
  async conceptForShare(projectId: string) {
    const project = await this.prisma.project.findUnique({ where: { id: projectId }, select: { ownerUserId: true } });
    if (!project) return null;
    const ctx = await this.core.load(project.ownerUserId, projectId, 'read', 'concept').catch(() => null);
    if (!ctx || !ctx.route.includes('concept')) return null;
    const version = await this.core.versionContent(this.core.stageOf(ctx, 'concept').currentVersionId);
    return version ? { document: await this.conceptView(ctx, 'concept', version.content), locale: ctx.project.locale } : null;
  }

  /**
   * What the estimates of the suggestions are made of: hours per effort, a working day, and — for the owner and managers
   * only — the hourly rates of specialists already working on the project, to take one as the rate in one tap.
   */
  private async estimateOptions(ctx: Awaited<ReturnType<JourneyCore['load']>>, projectId: string) {
    const manager = ctx.viewer.kind === 'member' && ['owner', 'manager'].includes(ctx.viewer.role);
    const assignments = manager ? await this.prisma.stageAssignment.findMany({
      where: { projectId, status: { in: ['active', 'completed'] }, hourlyRateTiyn: { not: null } },
      select: { email: true, hourlyRateTiyn: true, stage: { select: { stageKey: true } }, user: { select: { name: true } } }, take: 10,
    }) : [];
    return {
      hours: EFFORT_HOURS, hoursPerDay: ESTIMATE_LIMITS.hoursPerDay, maxRate: ESTIMATE_LIMITS.rate,
      rateHints: assignments.map((item) => ({ label: tr('{0} — {1}', [item.user?.name || item.email, tr(definitionOf(item.stage.stageKey as StageKey).title)]), rate: Math.round(item.hourlyRateTiyn! / 100) })),
    };
  }

  /**
   * What «Добавить в процесс» would change: the steps the suggestions chosen for the first version add to the business
   * process, and what cannot be added. available is false when the process has no version or was skipped.
   */
  private async suggestedSteps(ctx: Awaited<ReturnType<JourneyCore['load']>>, suggestions: unknown) {
    if (!ctx.route.includes('process') || !suggestions) return { available: false, added: [], skipped: [], canAdd: false };
    const process = this.core.stageOf(ctx, 'process');
    const version = process.status === 'skipped' ? null : await this.core.versionContent(process.currentVersionId);
    if (!version) return { available: false, added: [], skipped: [], canAdd: false };
    let chosen: Suggestions;
    try { chosen = normalizeSuggestions(suggestions); } catch { return { available: false, added: [], skipped: [], canAdd: false }; }
    const result = inProject(ctx, () => processWithSuggestedSteps(normalizeProcess(version.content), chosen));
    const canAdd = ctx.viewer.kind === 'member' && ['owner', 'manager'].includes(ctx.viewer.role) && result.added.length > 0;
    return { available: true, added: result.added, skipped: result.skipped, canAdd, processStatus: process.status };
  }

  /**
   * «Добавить в процесс»: the steps of the suggestions chosen for the first version become a new version of the business
   * process. An accepted process is opened again (the stages built on it keep its accepted version meanwhile); the owner
   * looks the new steps over and accepts the process again, and the usual change notices follow.
   */
  async addSuggestedSteps(userId: string, projectId: string) {
    const ctx = await this.core.load(userId, projectId, 'accept', 'process');
    if (!ctx.route.includes('process') || !ctx.route.includes('suggestions')) throw new NotFoundException('STAGE_NOT_FOUND');
    const process = this.core.stageOf(ctx, 'process');
    if (process.status === 'skipped') throw new ConflictException('PROCESS_SKIPPED');
    const suggestions = await this.core.versionContent(this.core.stageOf(ctx, 'suggestions').currentVersionId);
    const current = await this.core.versionContent(process.currentVersionId);
    if (!suggestions || !current) throw new BadRequestException('NOTHING_TO_ADD');
    const result = inProject(ctx, () => processWithSuggestedSteps(normalizeProcess(current.content), normalizeSuggestions(suggestions.content)));
    if (!result.added.length) throw new BadRequestException('NOTHING_TO_ADD');
    if (process.status === 'in_review') throw new ConflictException('STAGE_IN_REVIEW');
    if (process.status === 'approved' || process.status === 'imported') await this.reopen(userId, projectId, 'process');
    await this.saveDraft(userId, projectId, 'process', { content: result.process, baseVersionId: process.currentVersionId, note: 'Шаги из выбранных предложений' });
    await this.core.event(this.prisma, projectId, userId, 'suggestion_steps_added', 'process', { steps: result.added.length });
    return { data: { added: result.added, skipped: result.skipped } };
  }

  /** The concept as a file: Markdown or Word. The PDF is the print page in the browser, with the diagrams drawn. */
  async conceptFile(userId: string, projectId: string, format: 'md' | 'docx') {
    const ctx = await this.core.load(userId, projectId, 'read', 'concept');
    const stage = this.core.stageOf(ctx, 'concept');
    const version = await this.core.versionContent(stage.currentVersionId);
    if (!version) throw new ConflictException('NOTHING_TO_EXPORT');
    const document = await this.conceptView(ctx, 'concept', version.content);
    const base = slugFile(document.title) || 'concept';
    // Word has no place for the drawn diagrams; it says where to find them rather than dropping them silently.
    const note = document.diagrams.length ? `\n> ${inProject(ctx, () => tr('Схемы — в PDF-версии документа: «Скачать PDF» на странице этапа.'))}\n` : '';
    if (format === 'md') return { name: `${base}.md`, mime: 'text/markdown; charset=utf-8', data: Buffer.from(document.markdown, 'utf8') };
    return { name: `${base}.docx`, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: markdownToDocx(document.markdown + note, document.title) };
  }

  async skip(userId: string, projectId: string, key: string, reason: string) {
    const ctx = await this.core.load(userId, projectId, 'accept', key);
    const stageKey = key as StageKey;
    if (!definitionOf(stageKey).optional) throw new BadRequestException('STAGE_NOT_OPTIONAL');
    const stage = this.core.stageOf(ctx, key);
    if (['approved', 'imported', 'skipped'].includes(stage.status)) throw new ConflictException('STAGE_ALREADY_DONE');
    if (stage.status === 'in_review') throw new ConflictException('STAGE_IN_REVIEW');
    const next = unlockDependents(ctx.route, { ...ctx.statuses, [stageKey]: 'skipped' });
    const settled = await this.prisma.$transaction(async (tx) => {
      await this.core.writeStatuses(tx, ctx, next);
      await tx.projectStage.update({ where: { id: stage.id }, data: { reviewNote: reason } });
      // Nobody works on a skipped stage any more: specialists' hourly time so far is owed, and they keep read access
      // for the period the owner set, as after an acceptance.
      const working = await tx.stageAssignment.findMany({ where: { stageId: stage.id, status: 'active' }, select: { id: true, readDays: true } });
      const paid = await this.worktime.paymentsOnStop(tx, working.map((row) => row.id), 'stage_skipped');
      const doneAt = new Date();
      for (const row of working) await tx.stageAssignment.updateMany({ where: { id: row.id, status: 'active' }, data: { status: 'completed', completedAt: doneAt, readUntil: new Date(doneAt.getTime() + row.readDays * 86_400_000) } });
      await this.core.event(tx, projectId, userId, 'stage_skipped', key, { reason });
      return paid;
    });
    await this.worktime.notifySettled(settled);
    return this.journey(userId, projectId);
  }

  async submit(userId: string, projectId: string, key: string, versionId: string) {
    const ctx = await this.core.load(userId, projectId, 'write', key);
    const stage = this.core.stageOf(ctx, key);
    const policy = readPolicy((await this.approvalRow(stage.id)).approvalPolicy);
    // Without a policy the owner or a manager accepts directly; with one, anyone who works on the stage sends it to the reviewers.
    if (!policy && ctx.viewer.kind === 'member' && acceptRoles.has(ctx.role)) throw new ConflictException('OWNER_ACCEPTS_DIRECTLY');
    const stageKey = key as StageKey;
    if (!['in_progress', 'stale', 'changes_requested'].includes(stage.status)) throw new ConflictException('STAGE_NOT_SUBMITTABLE');
    if (stage.currentVersionId !== versionId) throw new ConflictException('STAGE_VERSION_CONFLICT');
    if (ctx.openNotices.some((notice) => notice.targetKey === stageKey)) throw new ConflictException('CHANGE_NOTICE_OPEN');
    if (!inputsSatisfied(ctx.route, ctx.dep, stageKey)) throw new ConflictException('STAGE_INPUTS_NOT_ACCEPTED');
    const version = await this.core.versionContent(versionId);
    const definition = definitionOf(stageKey);
    if (version && definition.artifactType !== 'site' && definition.artifactType !== 'handoff') {
      const issues = completenessIssues(definition.artifactType, version.content, await this.core.checkContext(ctx, key as StageKey));
      if (issues.length) throw new UnprocessableEntityException(`STAGE_INCOMPLETE:${issues.map((issue) => issue.key).join(',')}`);
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.projectStage.update({ where: { id: stage.id }, data: { status: 'in_review' } });
      await this.core.event(tx, projectId, userId, 'stage_submitted', key, { versionNumber: version?.versionNumber ?? null });
    });
    if (policy) await this.notifyReviewers(ctx, key, policy, userId, [], (await this.prisma.stageArtifactVersion.findUnique({ where: { id: versionId }, select: { createdByUserId: true } }))?.createdByUserId ?? null);
    else await this.core.notifyUser(ctx.project.ownerUserId, () => tr("Этап «{0}» в проекте «{1}» отправлен вам на приёмку. {2}", [tr(this.core.title(ctx, key as StageKey)), ctx.project.name, this.core.stageLink(projectId, key)]).trim()).catch(() => undefined);
    await this.worktime.recordAction(userId, projectId, key);
    return this.journey(userId, projectId);
  }

  async requestChanges(userId: string, projectId: string, key: string, note: string) {
    const ctx = await this.core.load(userId, projectId, 'read', key);
    const stage = this.core.stageOf(ctx, key);
    const policy = readPolicy((await this.approvalRow(stage.id)).approvalPolicy);
    // The owner and managers may always return a stage; a reviewer named in the policy may too.
    const managing = ctx.viewer.kind === 'member' && acceptRoles.has(ctx.role);
    const reviewer = ctx.viewer.kind === 'member' && Boolean(policy?.reviewers.includes(userId)) && APPROVER_ROLES.has(ctx.role);
    if (!managing && !reviewer) throw new ForbiddenException('STAGE_ACCEPT_FORBIDDEN');
    if (stage.status !== 'in_review') throw new ConflictException('STAGE_NOT_IN_REVIEW');
    await this.prisma.$transaction(async (tx) => {
      // A request for changes starts a new round: approvals already given were for the version as it was.
      await tx.projectStage.update({ where: { id: stage.id }, data: { status: 'changes_requested', reviewNote: note, approvalRound: { increment: 1 } } });
      await this.core.event(tx, projectId, userId, 'stage_changes_requested', key, {});
    });
    const leads = await this.prisma.stageAssignment.findMany({ where: { stageId: stage.id, status: 'active', role: 'lead' }, select: { userId: true } });
    const author = stage.currentVersionId ? await this.prisma.stageArtifactVersion.findUnique({ where: { id: stage.currentVersionId }, select: { createdByUserId: true } }) : null;
    // The leads, and a team member who made the version; the person asking does not get their own message.
    const recipients = new Set([...leads.map((lead) => lead.userId), author?.createdByUserId].filter((id): id is string => Boolean(id) && id !== userId));
    for (const id of recipients) {
      await this.core.notifyUser(id, () => (managing ? tr("Владелец проекта «{0}» просит доработать этап «{1}»: {2} {3}", [ctx.project.name, tr(this.core.title(ctx, key as StageKey)), note, this.core.stageLink(projectId, key)])
        : tr("Проверяющий в проекте «{0}» просит доработать этап «{1}»: {2} {3}", [ctx.project.name, tr(this.core.title(ctx, key as StageKey)), note, this.core.stageLink(projectId, key)])).trim()).catch(() => undefined);
    }
    return this.journey(userId, projectId);
  }

  async suggest(userId: string, projectId: string, key: string, input: { text: string; targetKey: string | null }) {
    const ctx = await this.core.load(userId, projectId, 'read', key);
    const assignment = this.core.assignmentFor(ctx, key);
    if (assignment?.role !== 'consultant' || assignment.status !== 'active') throw new ForbiddenException('SUGGEST_FORBIDDEN');
    const stage = this.core.stageOf(ctx, key);
    if (stage.status === 'approved' || stage.status === 'imported') throw new ConflictException('STAGE_ACCEPTED_REOPEN_FIRST');
    const created = await this.prisma.$transaction(async (tx) => {
      const suggestion = await tx.stageInstruction.create({
        data: { projectId, stageId: stage.id, authorUserId: userId, kind: 'suggestion', status: 'proposed', text: input.text, targetKey: input.targetKey },
        select: { id: true, text: true, targetKey: true, status: true, createdAt: true },
      });
      await this.core.event(tx, projectId, userId, 'suggestion_added', key, { suggestionId: suggestion.id });
      return suggestion;
    });
    await this.worktime.recordAction(userId, projectId, key);
    return { data: created };
  }

  async resolveSuggestion(userId: string, projectId: string, key: string, suggestionId: string, action: 'apply' | 'dismiss') {
    const ctx = await this.core.load(userId, projectId, 'write', key);
    const stage = this.core.stageOf(ctx, key);
    if (!isUuid(suggestionId)) throw new NotFoundException('SUGGESTION_NOT_FOUND');
    const suggestion = await this.prisma.stageInstruction.findFirst({ where: { id: suggestionId, stageId: stage.id, kind: 'suggestion', status: 'proposed' }, select: { id: true, text: true, targetKey: true } });
    if (!suggestion) throw new NotFoundException('SUGGESTION_NOT_FOUND');
    let result: unknown = null;
    if (action === 'apply') {
      // The suggestion becomes an AI instruction from the person who accepted it; failures leave it proposed.
      const current = await this.core.versionContent(stage.currentVersionId);
      const definition = definitionOf(key as StageKey);
      const target = suggestion.targetKey && current && lockableKeys(definition.artifactType, current.content).includes(suggestion.targetKey) ? suggestion.targetKey : null;
      result = (await this.stageAi.generate(userId, projectId, key, { instruction: suggestion.text, saveAs: 'one_off', targetKey: target })).data;
    }
    await this.prisma.stageInstruction.update({ where: { id: suggestion.id }, data: { status: action === 'apply' ? 'applied' : 'dismissed' } });
    await this.prisma.projectEvent.create({ data: { projectId, actorUserId: userId, type: action === 'apply' ? 'suggestion_applied' : 'suggestion_dismissed', stageKey: key, details: { suggestionId } } });
    return { data: { id: suggestion.id, status: action === 'apply' ? 'applied' : 'dismissed', generation: result } };
  }

  /**
   * Project life cycle (STAGE_WORK_MODEL §12.1):
   * pause: active → paused; resume: paused/completed → active; complete: active/paused → completed;
   * cancel: draft/active/paused → cancelled (owner; specialists lose access; frees the plan slot);
   * archive: active/paused/completed/draft/cancelled → archived (owner); unarchive: archived → active (owner, plan permitting).
   * Stage work is possible only in active and live projects (editableProject).
   */
  async setProjectStatus(userId: string, projectId: string, action: ProjectAction, reason?: string | null) {
    const ctx = await this.core.load(userId, projectId, 'members');
    // Archiving, cancelling and restoring change plan usage and close specialists' access, so only the owner may do them.
    const ownerOnly = action === 'archive' || action === 'unarchive' || action === 'cancel';
    if (ownerOnly ? ctx.role !== 'owner' : !acceptRoles.has(ctx.role)) throw new ForbiddenException('PROJECT_STATUS_FORBIDDEN');
    const from: Record<ProjectAction, string[]> = {
      pause: ['active'], complete: ['active', 'paused'], resume: ['completed', 'paused'], cancel: ['draft', 'active', 'paused'],
      archive: ['active', 'paused', 'completed', 'draft', 'cancelled'], unarchive: ['archived'],
    };
    if ((action === 'archive' || action === 'cancel' || action === 'pause') && ctx.project.status === 'live') throw new ConflictException(action === 'archive' ? 'UNPUBLISH_BEFORE_ARCHIVE' : 'UNPUBLISH_FIRST');
    if (!from[action].includes(ctx.project.status)) throw new ConflictException('PROJECT_STATUS_CONFLICT');
    if (action === 'unarchive') await this.billing.assertCanCreateProject(ctx.project.ownerUserId);
    const status = ({ pause: 'paused', complete: 'completed', resume: 'active', cancel: 'cancelled', archive: 'archived', unarchive: 'active' } as const)[action];
    const eventType = { pause: 'project_paused', complete: 'project_completed', resume: 'project_resumed', cancel: 'project_cancelled', archive: 'project_archived', unarchive: 'project_unarchived' }[action];
    const note = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : null;
    const settled = await this.prisma.$transaction(async (tx) => {
      await tx.project.update({ where: { id: projectId }, data: { status } });
      // Specialists stop working on a cancelled or archived project. Money already due to them is not touched, and the
      // hourly time they worked until now becomes due.
      let paid: Awaited<ReturnType<WorktimeService['paymentsOnStop']>> = [];
      if (action === 'archive' || action === 'cancel') {
        const working = await tx.stageAssignment.findMany({ where: { projectId, status: 'active' }, select: { id: true } });
        paid = await this.worktime.paymentsOnStop(tx, working.map((row) => row.id), 'project_closed');
        await tx.stageAssignment.updateMany({ where: { projectId, status: { in: ['invited', 'active'] } }, data: { status: 'revoked', revokedAt: new Date() } });
      }
      await this.core.event(tx, projectId, userId, eventType, null, note ? { reason: note } : {});
      return paid;
    });
    await this.worktime.notifySettled(settled);
    return this.journey(userId, projectId);
  }

  /** Project membership for other modules: role, whether the viewer may decide for the project, name and status. */
  async projectAccess(userId: string, projectId: string) {
    const ctx = await this.core.load(userId, projectId, 'members');
    return { role: ctx.role, canDecide: acceptRoles.has(ctx.role), name: ctx.project.name, status: ctx.project.status, projectType: ctx.type.key as string | null, hasSpecialists: (await this.prisma.stageAssignment.count({ where: { projectId, status: { in: ['invited', 'active', 'completed'] } } })) > 0 };
  }

  /** The ТЗ on screen as Markdown, with the accepted brief and process it was built on. */
  private async specDocument(ctx: Awaited<ReturnType<JourneyCore['load']>>, key: StageKey, content: unknown): Promise<string> {
    const inputs = await this.core.acceptedInputs(ctx, key);
    return specMarkdown({ brief: briefOf(inputs), process: (inputs.process?.content as BusinessProcess | undefined) ?? null, features: normalizeFeatures(content), locale: ctx.project.locale });
  }

  async result(userId: string, projectId: string) {
    const ctx = await this.core.load(userId, projectId, 'members');
    const stages = await Promise.all(ctx.route.map(async (key) => {
      const stage = this.core.stageOf(ctx, key);
      const accepted = isSatisfied(ctx.dep[key]) ? await this.core.versionContent(stage.approvedVersionId) : null;
      return { key, title: this.core.title(ctx, key), status: stage.status, statusLabel: statusExplanations[stage.status].label, accepted };
    }));
    const get = <T>(key: StageKey) => stages.find((stage) => stage.key === key)?.accepted?.content as T | undefined;
    const story = get<Story>('story');
    // Applications without «Цель»: their name and what they do come from the idea passport.
    const brief = get<Brief>('goal') ?? briefFromStory(story) ?? undefined;
    const offer = get<Offer>('offer');
    const content = get<ContentArtifact>('content');
    const site = get<SiteArtifact>('build');
    const openItems = stages.filter((stage) => !stage.accepted && stage.status !== 'skipped').map((stage) => `Этап «${stage.title}» не принят (${stage.statusLabel.toLowerCase()}).`);
    const technology = (await this.prisma.projectChoice.findUnique({ where: { projectId_cardKey: { projectId, cardKey: 'technologies' } }, select: { optionKey: true, reason: true } }));
    const stagesInfo = stages;
    // project.md is a project file: written in the project's language, with stage names translated.
    const projectMarkdown = (): string => {
      const stages = stagesInfo.map((stage) => ({ ...stage, title: tr(stage.title), statusLabel: tr(stage.statusLabel) }));
      const openItems = stages.filter((stage) => !stage.accepted && stage.status !== 'skipped').map((stage) => tr('Этап «{0}» не принят ({1}).', [stage.title, stage.statusLabel.toLowerCase()]));
      const technologyLabel: Record<string, string> = { buildpath: tr("технологии BuildPath"), developer: tr("свой стек у разработчика"), constructor: tr("конструктор сайтов") };
      const lines: string[] = [`# ${ctx.project.name}`, '', tr("Тип проекта: {0}", [tr(ctx.type.title)]), tr("Сформировано: {0}", [new Date().toISOString()])];
      if (technology) lines.push(tr("Технологии: {0}{1}", [technologyLabel[technology.optionKey] ?? technology.optionKey, technology.reason ? ` — ${technology.reason}` : '']));
      lines.push('');
      for (const stage of stages) lines.push(`- ${stage.title}: ${stage.accepted ? tr("принят, версия {0}", [stage.accepted.versionNumber]) : stage.statusLabel.toLowerCase()}`);
      if (story) lines.push('', tr("## Паспорт идеи"), '', ...storyMarkdown(story));
      if (brief && ctx.route.includes('goal')) {
        lines.push('', tr("## Паспорт проекта"), '', tr("- Название: {0}", [brief.businessName]), tr("- Чем занимаемся: {0}", [brief.whatYouDo]), tr("- Клиенты: {0}", [brief.audience]));
        if (brief.city) lines.push(tr("- Город: {0}", [brief.city]));
        for (const [label, value] of [[tr("Телефон"), brief.phone], [tr("Мессенджер"), brief.messenger], ['Email', brief.email], [tr("Адрес"), brief.address]] as const) if (value) lines.push(`- ${label}: ${value}`);
      }
      const idea = get<IdeaReview>('idea');
      if (idea) lines.push('', tr("## Разбор идеи"), '', ...ideaMarkdown(idea));
      const suggestions = get<Suggestions>('suggestions');
      if (suggestions?.items.length) lines.push('', tr("## Предложения функций"), '', suggestionsMarkdown(suggestions));
      if (offer) {
        lines.push('', tr("## Услуги"), '');
        for (const service of offer.services) lines.push(`- ${service.name}${service.price ? ` — ${service.price}` : ''}${service.description ? `. ${service.description}` : ''}`);
        if (offer.hours) lines.push('', tr("Часы работы: {0}", [offer.hours]));
      }
      const schedule = get<Schedule>('schedule');
      if (schedule) {
        lines.push('', tr("## Расписание и запись"), '', tr("Часовой пояс: {0}. Шаг времени: {1} мин. Запись не позже чем за {2} ч, на {3} дн. вперёд; отмена клиентом — не позже чем за {4} ч.", [schedule.timezone, schedule.rules.slotStep, schedule.rules.minNoticeHours, schedule.rules.horizonDays, schedule.rules.cancelHours]), '');
        for (const service of schedule.services) lines.push(tr("- {0}: {1} мин", [service.name, service.minutes]));
        for (const master of schedule.masters) {
          const days = master.week.map((day, index) => (day ? `${weekdayShort(index)} ${hoursText(day)}` : null)).filter(Boolean).join(', ');
          lines.push(tr("- Мастер {0}: {1}; {2}", [master.name, master.services.length ? master.services.join(', ') : tr("все услуги"), days || tr("нет рабочих дней")]));
        }
      }
      const map = get<Sitemap>('sitemap');
      if (map) {
        lines.push('', tr('## Карта сайта'), '');
        for (const page of map.pages) lines.push(`- \`${page.path}\` — ${page.title}${page.purpose ? `: ${page.purpose}` : ''}`);
      }
      const paths = get<CustomerPaths>('paths');
      if (paths?.paths.length) lines.push('', tr('## Путь клиента'), '', ...pathsMarkdown(paths));
      const store = get<Catalog>('products');
      if (store) {
        lines.push('', tr('## Каталог товаров'), '');
        for (const product of store.products) lines.push(`- ${product.name} — ${tenge(product.price)}${product.unit ? ` / ${product.unit}` : ''}${product.available ? '' : ` (${tr('нет в наличии')})`}`);
        lines.push('', tr('Получение: {0}', [store.delivery.map((option) => `${option.title} — ${option.price ? tenge(option.price) : tr('бесплатно')}`).join('; ')]));
      }
      if (content) {
        lines.push('', tr("## Тексты сайта"), '', tr("Заголовок для поиска: {0}", [content.seo.title]), tr("Описание для поиска: {0}", [content.seo.description]));
        for (const section of content.sections) {
          lines.push('', `### ${section.title || tr(sectionTypeLabels[section.type])}`, '');
          if (section.text) lines.push(section.text);
          for (const item of section.items) lines.push(`- ${item.title}${item.text ? ` — ${item.text}` : ''}`);
          if (section.buttonLabel) lines.push(tr("[Кнопка: {0}]", [section.buttonLabel]));
        }
      }
      if (openItems.length) lines.push('', tr("## Что ещё не сделано"), '', ...openItems.map((item) => `- ${item}`));
      if (site?.meta?.hasForm) lines.push('', tr("> Форма заявки работает, когда сайт опубликован на BuildPath. На другом хостинге форму нужно подключить к своему обработчику."));
      return `${lines.join('\n')}\n`;
    };
    const files = [{ name: 'project.md', mimeType: 'text/markdown', content: inProject(ctx, projectMarkdown) }];
    if (site) files.push({ name: 'site.html', mimeType: 'text/html', content: await this.core.inline(projectId, site.html) });
    // Other pages of a multi-page site, laid out as on a static host: /services → pages/services/index.html.
    for (const page of site?.pages ?? []) if (page.path !== '/') files.push({ name: `pages${page.path}/index.html`, mimeType: 'text/html', content: await this.core.inline(projectId, page.html) });
    const conceptContent = get<Concept>('concept');
    if (conceptContent) files.push({ name: 'concept.md', mimeType: 'text/markdown', content: (await this.conceptView(ctx, 'concept', conceptContent)).markdown });
    const pack = get<HandoffArtifact>('handoff');
    for (const file of pack?.files ?? []) files.push({ name: `handoff/${file.name}`, mimeType: file.mimeType, content: file.content });
    // The ТЗ as its own document for sites; an app's package already carries it as handoff/spec.md.
    const spec = get<AppFeatures>('features');
    if (spec && !pack) files.push({ name: 'spec.md', mimeType: 'text/markdown', content: specMarkdown({ brief: brief ?? null, process: get<BusinessProcess>('process') ?? null, features: normalizeFeatures(spec), locale: ctx.project.locale }) });
    const plan = get<TechPlan>('techplan');
    if (plan && !pack) {
      files.push({ name: 'architecture.md', mimeType: 'text/markdown', content: inProject(ctx, () => techPlanMarkdown(plan)) });
      if (plan.api || plan.kind === 'booking') files.push({ name: plan.kind === 'site' ? 'lead-api.yaml' : 'booking-api.yaml', mimeType: 'text/yaml', content: plan.api || inProject(ctx, () => bookingApiContract()) });
    }
    files.push({
      name: 'project.json', mimeType: 'application/json',
      content: JSON.stringify({
        catalogVersion: ROUTE_CATALOG_VERSION, project: { name: ctx.project.name, type: ctx.type.key },
        stages: stages.map((stage) => ({ key: stage.key, status: stage.status, acceptedVersion: stage.accepted?.versionNumber ?? null, content: stage.key === 'build' || stage.key === 'handoff' ? undefined : stage.accepted?.content ?? null })),
        openItems,
      }, null, 2),
    });
    await this.core.event(this.prisma, projectId, userId, 'result_downloaded', null, { stages: stages.map((stage) => ({ key: stage.key, version: stage.accepted?.versionNumber ?? null })) });
    return { data: { generatedAt: new Date().toISOString(), complete: openItems.length === 0, openItems, siteReady: Boolean(site), files } };
  }

  // --- Delegated to the split services (public API kept for controllers, the bot and other modules) ---

  setProvider(provider: StageAiProvider | null): void { this.core.setProvider(provider); }
  aiConfigured(): boolean { return Boolean(this.core.ai()); }
  generate(...args: Parameters<StageAiService['generate']>) { return this.stageAi.generate(...args); }
  proposeChange(...args: Parameters<StageAiService['propose']>) { return this.stageAi.propose(...args); }
  applyProposal(...args: Parameters<StageAiService['applyProposal']>) { return this.stageAi.applyProposal(...args); }
  dismissProposal(...args: Parameters<StageAiService['dismissProposal']>) { return this.stageAi.dismissProposal(...args); }
  aiHistory(...args: Parameters<StageAiService['aiHistory']>) { return this.stageAi.aiHistory(...args); }
  changeNotices(...args: Parameters<ChangeNoticesService['changeNotices']>) { return this.changes.changeNotices(...args); }
  explainChange(...args: Parameters<ChangeNoticesService['explainChange']>) { return this.changes.explainChange(...args); }
  actOnChange(...args: Parameters<ChangeNoticesService['actOnChange']>) { return this.changes.actOnChange(...args); }
  setChangeResponseDays(...args: Parameters<ChangeNoticesService['setChangeResponseDays']>) { return this.changes.setChangeResponseDays(...args); }
  processChangeDeadlines(...args: Parameters<ChangeNoticesService['processChangeDeadlines']>) { return this.changes.processChangeDeadlines(...args); }
}

/** What the stage screen shows of a package: checks and the file list with sizes; the files themselves come with the result. */
function handoffView(pack: HandoffArtifact) {
  return { checks: pack.checks, compiledAt: pack.compiledAt, packageVersion: pack.packageVersion, sourceVersionIds: pack.sourceVersionIds, files: pack.files.map((file) => ({ name: file.name, bytes: Buffer.byteLength(file.content, 'utf8') })) };
}
