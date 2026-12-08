import { tr } from '../i18n/i18n.js';
import { BadRequestException, ConflictException, ForbiddenException, GoneException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { WorktimeService } from './worktime.service.js';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../database/prisma.service.js';
import { emailConfig, sendEmail } from '../notifications/email.js';
import { escapeHtml } from './site-renderer.js';
import { routeInputs, type StageKey, definitionOf } from './catalog.js';
import { DEFAULT_SCOPE, HIDEABLE_PARTS, editModesFor, hideableFor, parseScope, scopeLines, scopeOf, type AccessScope } from './access-scope.js';
import { BillingService } from '../billing/billing.service.js';
import { confidentialityHash, confidentialityPending, confidentialitySelect, confidentialityView, defaultConfidentiality, readConfidentiality } from './confidentiality.js';
import { reviewState } from '../catalog/catalog-rules.js';

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const manageRoles = new Set(['owner', 'manager']);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

/** Plain-language access summary shown to the owner before inviting and to the specialist before accepting. */
export const roleAccess = {
  lead: {
    title: 'Ведущий этапа',
    explanation: 'Направляет ИИ на этом этапе: даёт инструкции, правит результат и отправляет его вам на приёмку. Принимаете этап вы.',
    can: ['Видеть принятые результаты этапов, от которых зависит этот этап', 'Давать инструкции ИИ и править результат этого этапа', 'Отправлять результат вам на приёмку'],
    forSpecialist: {
      explanation: 'Вы направляете ИИ на этом этапе: даёте инструкции, правите результат и отправляете его владельцу на приёмку. Принимает этап владелец.',
      can: ['Видеть принятые результаты этапов, от которых зависит этот этап', 'Давать инструкции ИИ и править результат этого этапа', 'Отправлять результат владельцу на приёмку'],
    },
  },
  consultant: {
    title: 'Консультант',
    explanation: 'Смотрит этап и предлагает правки. Ведущий или вы решаете, отправить ли предложение ИИ.',
    can: ['Видеть этот этап и результаты, от которых он зависит', 'Предлагать правки для ИИ'],
    forSpecialist: {
      explanation: 'Вы смотрите этап и предлагаете правки. Ведущий этапа или владелец решает, отправить ли предложение ИИ.',
      can: ['Видеть этот этап и результаты, от которых он зависит', 'Предлагать правки для ИИ'],
    },
  },
  cannot: ['Видеть другие этапы проекта', 'Публиковать сайт, видеть заявки и настройки проекта', 'Скачивать результат проекта', 'Приглашать других людей'],
  afterAcceptance: 'После того как вы примете этап, специалист больше не сможет его менять; смотреть сможет ещё 7 дней.',
  afterAcceptanceForSpecialist: 'Когда владелец примет этап, менять его будет нельзя; смотреть можно ещё 7 дней.',
} as const;

function maskEmail(email: string): string {
  const [name, domain] = email.split('@');
  return `${name.slice(0, 2)}${'•'.repeat(Math.max(1, name.length - 2))}@${domain}`;
}

export type SpecialistTerms = {
  payKind: 'none' | 'fixed' | 'hourly'; fixedAmount: number | null; hourlyRate: number | null;
  hourLimit: number | null; weeklyHourLimit: number | null; revisionsIncluded: number | null; onlyResultTime: boolean;
};
const termsSelect = { payKind: true, fixedAmountTiyn: true, hourlyRateTiyn: true, hourLimit: true, weeklyHourLimit: true, revisionsIncluded: true, onlyResultTime: true } as const;
type TermsRow = { payKind: string; fixedAmountTiyn: number | null; hourlyRateTiyn: number | null; hourLimit: number | null; weeklyHourLimit: number | null; revisionsIncluded: number | null; onlyResultTime: boolean };

function termsData(terms: SpecialistTerms) {
  return {
    payKind: terms.payKind,
    fixedAmountTiyn: terms.payKind === 'fixed' && terms.fixedAmount !== null ? Math.round(terms.fixedAmount * 100) : null,
    hourlyRateTiyn: terms.payKind === 'hourly' && terms.hourlyRate !== null ? Math.round(terms.hourlyRate * 100) : null,
    hourLimit: terms.payKind === 'hourly' ? terms.hourLimit : null,
    weeklyHourLimit: terms.payKind === 'hourly' ? terms.weeklyHourLimit : null,
    revisionsIncluded: terms.payKind === 'fixed' ? terms.revisionsIncluded : null,
    onlyResultTime: terms.payKind === 'hourly' ? terms.onlyResultTime : false,
  };
}
function termsView(row: TermsRow): SpecialistTerms {
  return {
    payKind: (['fixed', 'hourly'].includes(row.payKind) ? row.payKind : 'none') as SpecialistTerms['payKind'],
    fixedAmount: row.fixedAmountTiyn === null ? null : row.fixedAmountTiyn / 100, hourlyRate: row.hourlyRateTiyn === null ? null : row.hourlyRateTiyn / 100,
    hourLimit: row.hourLimit, weeklyHourLimit: row.weeklyHourLimit, revisionsIncluded: row.revisionsIncluded, onlyResultTime: row.onlyResultTime,
  };
}
const money = (value: number) => `${value.toLocaleString('ru-RU')} ₸`;
/** One plain sentence for the invite page, the e-mail and the list of specialists. */
export function termsText(terms: SpecialistTerms): string {
  if (terms.payKind === 'fixed') {
    return tr("Фиксированная цена за этап: {0}. Оплата после того, как владелец примет результат{1}.", [money(terms.fixedAmount ?? 0), terms.revisionsIncluded !== null ? tr("; в цену входит правок: {0}", [terms.revisionsIncluded]) : '']);
  }
  if (terms.payKind === 'hourly') {
    const parts = [tr("Почасовая ставка: {0} в час, не больше {1} ч на этап", [money(terms.hourlyRate ?? 0), terms.hourLimit])];
    if (terms.weeklyHourLimit) parts.push(tr("до {0} ч в неделю", [terms.weeklyHourLimit]));
    parts.push(terms.onlyResultTime ? 'оплачивается только время, в которое были действия на этапе' : 'оплачивается подтверждённое время');
    return tr("{0}. Платформа считает время, пока вы работаете на этапе; оплата после того, как владелец примет результат.", [parts.join(', ')]);
  }
  return 'Без оплаты через платформу: условия вы обсуждаете с владельцем сами.';
}
const TIME_RULES = [
  'Время считается, пока страница этапа открыта и вы что-то делаете. Через 5 минут без действий учёт останавливается.',
  'Владелец видит табель: когда вы работали и были ли в это время действия на этапе (черновики, запросы к ИИ, отправка на проверку).',
  'Если вы работали вне платформы, можно добавить время вручную с пояснением — владелец его подтвердит или оспорит.',
  'Записи, которые владелец не оспорил за 3 дня, считаются подтверждёнными.',
  'Когда лимит часов закончится, учёт остановится, пока владелец его не увеличит.',
];

/** The hash of the terms text the specialist read, from { confidentialityHash } or { hash }. */
function hashOf(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = (raw as Record<string, unknown>).confidentialityHash ?? (raw as Record<string, unknown>).hash;
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

@Injectable()
export class SpecialistsService {
  constructor(private readonly prisma: PrismaService, private readonly billing: BillingService, @Optional() private readonly worktime?: WorktimeService) {}

  private async manager(userId: string, projectId: string, stageKey?: string) {
    if (!isUuid(projectId)) throw new NotFoundException('PROJECT_NOT_FOUND');
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, members: { some: { userId, status: 'active' } } },
      select: {
        id: true, name: true, status: true,
        members: { where: { userId, status: 'active' }, select: { role: true } },
        owner: { select: { name: true, email: true } },
        stages: { orderBy: { position: 'asc' }, select: { id: true, stageKey: true, status: true } },
      },
    });
    if (!project) throw new NotFoundException('PROJECT_NOT_FOUND');
    if (!manageRoles.has(project.members[0]?.role ?? '')) throw new ForbiddenException('SPECIALISTS_FORBIDDEN');
    const stage = stageKey ? project.stages.find((item) => item.stageKey === stageKey) : undefined;
    if (stageKey && !stage) throw new NotFoundException('STAGE_NOT_FOUND');
    return { project, stage };
  }

  /** The route and the stage's inputs, for checking an access scope. */
  private scopeContext(project: { stages: Array<{ stageKey: string }> }, stageKey: string) {
    const route = project.stages.map((item) => item.stageKey as StageKey);
    return { route, stageKey: stageKey as StageKey, inputs: routeInputs(route, stageKey as StageKey) };
  }

  /** What the owner can choose for an assignment on this stage: more results to open and parts to hide. */
  private scopeOptions(project: { stages: Array<{ stageKey: string }> }, stageKey: string) {
    const ctx = this.scopeContext(project, stageKey);
    const extra = ctx.route.filter((key) => key !== stageKey && !ctx.inputs.includes(key));
    return {
      inputs: ctx.inputs.map((key) => ({ key, title: definitionOf(key).title })),
      extraStages: extra.map((key) => ({ key, title: definitionOf(key).title })),
      hideable: hideableFor(ctx.stageKey, ctx.route).map((part) => ({ key: part, title: HIDEABLE_PARTS[part].title, stageKey: HIDEABLE_PARTS[part].stage })),
      readDaysMax: 30,
      editModes: editModesFor(ctx.stageKey),
    };
  }

  /** Changes what a specialist can see and do; applies at once, also to an already accepted invitation. */
  async updateAccess(userId: string, projectId: string, assignmentId: string, raw: unknown) {
    const { project } = await this.manager(userId, projectId);
    if (!isUuid(assignmentId)) throw new NotFoundException('ASSIGNMENT_NOT_FOUND');
    const row = await this.prisma.stageAssignment.findFirst({
      where: { id: assignmentId, projectId, status: { in: ['invited', 'active', 'completed'] } },
      select: { id: true, extraReadStages: true, hiddenParts: true, allowDownload: true, watermark: true, readDays: true, editMode: true, completedAt: true, status: true, stage: { select: { stageKey: true } } },
    });
    if (!row) throw new NotFoundException('ASSIGNMENT_NOT_FOUND');
    const scope = parseScope(raw, this.scopeContext(project, row.stage.stageKey), scopeOf(row));
    // After acceptance the read period counts from the moment the stage was accepted.
    const readUntil = row.status === 'completed' && row.completedAt ? new Date(row.completedAt.getTime() + scope.readDays * 86_400_000) : undefined;
    await this.prisma.$transaction(async (tx) => {
      await tx.stageAssignment.update({ where: { id: row.id }, data: { ...scope, ...(readUntil ? { readUntil } : {}) } });
      await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'specialist_access_changed', stageKey: row.stage.stageKey, details: { assignmentId: row.id, ...scope } } });
    });
    return { data: { id: row.id, access: scope, accessText: scopeLines(scope) } };
  }

  async list(userId: string, projectId: string, stageKey: string) {
    const { project, stage } = await this.manager(userId, projectId, stageKey);
    const rows = await this.prisma.stageAssignment.findMany({
      where: { stageId: stage!.id, status: { not: 'revoked' } }, orderBy: { createdAt: 'desc' },
      select: { id: true, userId: true, email: true, role: true, status: true, aiBudget: true, aiUsed: true, inviteExpiresAt: true, acceptedAt: true, completedAt: true, readUntil: true, extraReadStages: true, hiddenParts: true, allowDownload: true, watermark: true, readDays: true, editMode: true, user: { select: { name: true, specialistProfile: { select: { id: true, displayName: true, published: true } } } }, ...confidentialitySelect, review: { select: { rating: true, text: true, reply: true, createdAt: true, authorUserId: true, hiddenAt: true, moderationNote: true } }, ...termsSelect },
    });
    return {
      data: {
        assignments: rows.map(({ user, review, userId: specialistId, confidentialityText, confidentialityAcceptedHash, confidentialityAcceptedAt, payKind, fixedAmountTiyn, hourlyRateTiyn, hourLimit, weeklyHourLimit, revisionsIncluded, onlyResultTime, extraReadStages, hiddenParts, allowDownload, watermark, readDays, editMode, ...row }) => {
          const access = scopeOf({ extraReadStages, hiddenParts, allowDownload, watermark, readDays, editMode });
          const terms = termsView({ payKind, fixedAmountTiyn, hourlyRateTiyn, hourLimit, weeklyHourLimit, revisionsIncluded, onlyResultTime });
          const profile = user?.specialistProfile?.published ? user.specialistProfile : null;
          return {
            ...row, name: profile?.displayName ?? user?.name ?? null, profileId: profile?.id ?? null, inviteExpired: row.status === 'invited' && row.inviteExpiresAt < new Date(), terms, termsText: termsText(terms), access, accessText: scopeLines(access),
            confidentiality: confidentialityView({ confidentialityText, confidentialityAcceptedHash, confidentialityAcceptedAt }),
            review: review ? { rating: review.rating, text: review.text, reply: review.reply, hidden: Boolean(review.hiddenAt), moderationNote: review.hiddenAt ? review.moderationNote : null } : null,
            canReview: !review?.hiddenAt && reviewState({ status: row.status, userId: specialistId }, review, userId).allowed,
          };
        }),
        roles: roleAccess,
        accessOptions: this.scopeOptions(project, stageKey),
        defaultAccess: DEFAULT_SCOPE,
        defaultConfidentiality: defaultConfidentiality(),
      },
    };
  }

  async invite(userId: string, projectId: string, stageKey: string, input: { email: string; role: 'lead' | 'consultant'; aiBudget: number | null; terms: SpecialistTerms; access?: unknown; confidentiality?: unknown }) {
    const { project, stage } = await this.manager(userId, projectId, stageKey);
    const scope = parseScope(input.access, this.scopeContext(project, stageKey));
    const confidentialityText = readConfidentiality(input.confidentiality);
    if (!['active', 'live'].includes(project.status)) throw new ConflictException('PROJECT_NOT_ACTIVE');
    if (stage!.status === 'approved' || stage!.status === 'imported') throw new ConflictException('STAGE_ACCEPTED_REOPEN_FIRST');
    await this.billing.assertCanInviteSpecialists(projectId);
    const email = input.email.trim().toLowerCase();
    if (email === project.owner.email.trim().toLowerCase()) throw new BadRequestException('CANNOT_INVITE_OWNER');
    const member = await this.prisma.projectMember.findFirst({ where: { projectId, status: 'active', user: { emailNormalized: email } }, select: { id: true } });
    if (member) throw new ConflictException('ALREADY_PROJECT_MEMBER');
    const open = await this.prisma.stageAssignment.findMany({ where: { stageId: stage!.id, status: { in: ['invited', 'active'] } }, select: { email: true, role: true } });
    if (open.some((item) => item.email === email)) throw new ConflictException('ALREADY_INVITED');
    if (input.role === 'lead' && open.some((item) => item.role === 'lead')) throw new ConflictException('LEAD_ALREADY_ASSIGNED');
    const token = randomBytes(24).toString('base64url');
    const assignment = await this.prisma.$transaction(async (tx) => {
      const created = await tx.stageAssignment.create({
        data: { projectId, stageId: stage!.id, email, role: input.role, inviteTokenHash: digest(token), inviteExpiresAt: new Date(Date.now() + INVITE_TTL_MS), aiBudget: input.aiBudget, invitedByUserId: userId, ...termsData(input.terms), ...scope, confidentialityText },
        select: { id: true, email: true, role: true, status: true, aiBudget: true, inviteExpiresAt: true },
      });
      if (input.role === 'lead' && stage!.status === 'ready') await tx.projectStage.update({ where: { id: stage!.id }, data: { status: 'awaiting_lead' } });
      await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'specialist_invited', stageKey, details: { assignmentId: created.id, role: input.role, aiBudget: input.aiBudget, payKind: input.terms.payKind, ...scope, confidentiality: confidentialityText !== null } } });
      return created;
    });
    const appUrl = process.env.PUBLIC_APP_URL ?? 'http://localhost:3000';
    const inviteUrl = new URL(`/invite/${token}`, appUrl).toString();
    const mail = emailConfig();
    const stageTitle = definitionOf(stageKey as StageKey).title;
    const inviter = project.owner.name ?? project.owner.email;
    const emailSent = mail ? await sendEmail(mail, email, tr("Приглашение в проект «{0}»", [project.name]),
      tr("<p>{0} приглашает вас в проект «{1}» на этап «{2}» как {3}.</p><p>{4}</p><p><a href=\"{5}\">Открыть приглашение</a></p><p>Ссылка действует 7 дней.</p>", [escapeHtml(inviter), escapeHtml(project.name), escapeHtml(stageTitle), escapeHtml(roleAccess[input.role].title.toLowerCase()), escapeHtml(termsText(input.terms)), escapeHtml(inviteUrl)])) : false;
    return { data: { assignment, inviteUrl, emailSent } };
  }

  async revoke(userId: string, projectId: string, assignmentId: string) {
    await this.manager(userId, projectId);
    if (!isUuid(assignmentId)) throw new NotFoundException('ASSIGNMENT_NOT_FOUND');
    const assignment = await this.prisma.stageAssignment.findFirst({ where: { id: assignmentId, projectId, status: { not: 'revoked' } }, select: { id: true, role: true, stageId: true, stage: { select: { status: true, stageKey: true } } } });
    if (!assignment) throw new NotFoundException('ASSIGNMENT_NOT_FOUND');
    const worktime = this.worktime ?? new WorktimeService(this.prisma);
    const settled = await this.prisma.$transaction(async (tx) => {
      // Hourly time worked until now is owed even though the stage was not accepted (STAGE_WORK_MODEL §29).
      const paid = await worktime.paymentsOnStop(tx, [assignment.id], 'revoked');
      await tx.stageAssignment.update({ where: { id: assignment.id }, data: { status: 'revoked', revokedAt: new Date(), readUntil: null } });
      if (assignment.role === 'lead' && assignment.stage.status === 'awaiting_lead') await tx.projectStage.update({ where: { id: assignment.stageId }, data: { status: 'ready' } });
      await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'specialist_revoked', stageKey: assignment.stage.stageKey, details: { assignmentId } } });
      return paid;
    });
    await worktime.notifySettled(settled);
  }

  private async byToken(token: string) {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new NotFoundException('INVITE_NOT_FOUND');
    const assignment = await this.prisma.stageAssignment.findUnique({
      where: { inviteTokenHash: digest(token) },
      select: {
        id: true, email: true, role: true, status: true, aiBudget: true, inviteExpiresAt: true, userId: true, projectId: true, stageId: true, extraReadStages: true, hiddenParts: true, allowDownload: true, watermark: true, readDays: true, editMode: true, ...termsSelect, ...confidentialitySelect,
        stage: { select: { stageKey: true, status: true } },
        project: { select: { name: true, owner: { select: { name: true, email: true } } } },
      },
    });
    if (!assignment) throw new NotFoundException('INVITE_NOT_FOUND');
    return assignment;
  }

  async inviteInfo(token: string) {
    const invite = await this.byToken(token);
    const definition = definitionOf(invite.stage.stageKey as StageKey);
    const lines = scopeLines(scopeOf(invite));
    return {
      data: {
        projectName: invite.project.name, invitedBy: invite.project.owner.name ?? maskEmail(invite.project.owner.email),
        stageKey: invite.stage.stageKey, stageTitle: definition.title, stagePurpose: definition.purpose,
        role: invite.role, roleTitle: roleAccess[invite.role].title, roleExplanation: roleAccess[invite.role].forSpecialist.explanation,
        can: [...roleAccess[invite.role].forSpecialist.can, ...lines.can], cannot: [...roleAccess.cannot.map((item) => (invite.extraReadStages.length && item === 'Видеть другие этапы проекта' ? 'Видеть остальные этапы проекта' : item)), ...lines.cannot], afterAcceptance: lines.afterAcceptance,
        aiBudget: invite.aiBudget, email: maskEmail(invite.email), status: invite.status,
        terms: termsView(invite), termsText: termsText(termsView(invite)), timeRules: TIME_RULES,
        confidentiality: invite.confidentialityText === null ? null : { text: invite.confidentialityText, hash: confidentialityHash(invite.confidentialityText) },
        expired: invite.status === 'invited' && invite.inviteExpiresAt < new Date(), projectId: invite.status === 'active' ? invite.projectId : null,
      },
    };
  }

  async accept(userId: string, userEmail: string, token: string, raw?: unknown) {
    const invite = await this.byToken(token);
    if (invite.status === 'active' && invite.userId === userId) return { data: { projectId: invite.projectId, stageKey: invite.stage.stageKey } };
    if (invite.status !== 'invited') throw new GoneException('INVITE_NOT_AVAILABLE');
    if (invite.inviteExpiresAt < new Date()) throw new GoneException('INVITE_EXPIRED');
    // The invitation is bound to the address it was sent to, so a forwarded link cannot be used by someone else.
    if (userEmail.trim().toLowerCase() !== invite.email) throw new ForbiddenException('INVITE_EMAIL_MISMATCH');
    const member = await this.prisma.projectMember.findFirst({ where: { projectId: invite.projectId, userId, status: 'active' }, select: { id: true } });
    if (member) throw new ConflictException('ALREADY_PROJECT_MEMBER');
    // Terms in the invitation are accepted together with it, by the exact text the specialist read.
    const hash = invite.confidentialityText === null ? null : confidentialityHash(invite.confidentialityText);
    if (hash !== null && hashOf(raw) !== hash) throw new ConflictException('CONFIDENTIALITY_NOT_ACCEPTED');
    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const updated = await tx.stageAssignment.updateMany({ where: { id: invite.id, status: 'invited', confidentialityText: invite.confidentialityText }, data: { status: 'active', userId, acceptedAt: now, ...(hash ? { confidentialityAcceptedHash: hash, confidentialityAcceptedAt: now } : {}) } });
      if (updated.count !== 1) throw new GoneException('INVITE_NOT_AVAILABLE');
      if (invite.role === 'lead' && invite.stage.status === 'awaiting_lead') await tx.projectStage.update({ where: { id: invite.stageId }, data: { status: 'ready' } });
      await tx.projectEvent.create({ data: { projectId: invite.projectId, actorUserId: userId, type: 'specialist_joined', stageKey: invite.stage.stageKey, details: { assignmentId: invite.id, role: invite.role, ...(hash ? { confidentialityHash: hash } : {}) } } });
    });
    return { data: { projectId: invite.projectId, stageKey: invite.stage.stageKey } };
  }

  async mine(userId: string) {
    const rows = await this.prisma.stageAssignment.findMany({
      where: { userId, OR: [{ status: 'active' }, { status: 'completed', readUntil: { gt: new Date() } }] }, orderBy: { updatedAt: 'desc' }, take: 100,
      select: { id: true, role: true, status: true, aiBudget: true, aiUsed: true, readUntil: true, projectId: true, ...confidentialitySelect, project: { select: { name: true } }, stage: { select: { stageKey: true, status: true } } },
    });
    return {
      data: rows.map((row) => ({
        id: row.id, projectId: row.projectId, projectName: row.project.name, stageKey: row.stage.stageKey, stageTitle: definitionOf(row.stage.stageKey as StageKey)?.title ?? row.stage.stageKey,
        stageStatus: row.stage.status, role: row.role, roleTitle: roleAccess[row.role].title, status: row.status, aiBudget: row.aiBudget, aiUsed: row.aiUsed, readUntil: row.readUntil, confidentialityPending: confidentialityPending(row),
      })),
    };
  }

  /** Owner or manager: { text: null | true | string } — turns the terms off, on with the template, or sets the text. */
  async setConfidentiality(userId: string, projectId: string, assignmentId: string, raw: unknown) {
    await this.manager(userId, projectId);
    if (!isUuid(assignmentId)) throw new NotFoundException('ASSIGNMENT_NOT_FOUND');
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    if (Object.keys(input).some((key) => key !== 'text')) throw new BadRequestException('CONFIDENTIALITY_INVALID');
    const text = readConfidentiality(input.text);
    const row = await this.prisma.stageAssignment.findFirst({ where: { id: assignmentId, projectId, status: { in: ['invited', 'active', 'completed'] } }, select: { id: true, stage: { select: { stageKey: true } }, ...confidentialitySelect } });
    if (!row) throw new NotFoundException('ASSIGNMENT_NOT_FOUND');
    if (row.confidentialityText !== text) {
      await this.prisma.$transaction(async (tx) => {
        await tx.stageAssignment.update({ where: { id: row.id }, data: { confidentialityText: text } });
        await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'specialist_confidentiality_changed', stageKey: row.stage.stageKey, details: { assignmentId: row.id, enabled: text !== null, ...(text !== null ? { hash: confidentialityHash(text) } : {}) } } });
      });
    }
    return { data: { id: row.id, confidentiality: confidentialityView({ ...row, confidentialityText: text }) } };
  }

  /** The specialist: terms in this project still to accept before the stage opens. */
  async pendingConfidentiality(userId: string, projectId: string) {
    if (!isUuid(projectId)) throw new NotFoundException('PROJECT_NOT_FOUND');
    const now = new Date();
    const rows = await this.prisma.stageAssignment.findMany({
      where: { projectId, userId, OR: [{ status: 'active' }, { status: 'completed', readUntil: { gt: now } }], confidentialityText: { not: null } },
      select: { id: true, project: { select: { name: true, owner: { select: { name: true, email: true } } } }, stage: { select: { stageKey: true } }, ...confidentialitySelect },
    });
    const pending = rows.filter((row) => confidentialityPending(row));
    if (!rows.length && !(await this.prisma.stageAssignment.count({ where: { projectId, userId } }))) throw new NotFoundException('PROJECT_NOT_FOUND');
    return {
      data: {
        projectName: rows[0]?.project.name ?? null,
        invitedBy: rows[0] ? rows[0].project.owner.name ?? maskEmail(rows[0].project.owner.email) : null,
        pending: pending.map((row) => ({ assignmentId: row.id, stageKey: row.stage.stageKey, stageTitle: definitionOf(row.stage.stageKey as StageKey)?.title ?? row.stage.stageKey, ...confidentialityView(row)! })),
      },
    };
  }

  /** The specialist accepts the current text: { hash } must name the text they read. */
  async acceptConfidentiality(userId: string, projectId: string, assignmentId: string, raw: unknown) {
    if (!isUuid(projectId) || !isUuid(assignmentId)) throw new NotFoundException('ASSIGNMENT_NOT_FOUND');
    const row = await this.prisma.stageAssignment.findFirst({ where: { id: assignmentId, projectId, userId, status: { in: ['active', 'completed'] } }, select: { id: true, stage: { select: { stageKey: true } }, ...confidentialitySelect } });
    if (!row || row.confidentialityText === null) throw new NotFoundException('ASSIGNMENT_NOT_FOUND');
    const hash = confidentialityHash(row.confidentialityText);
    if (hashOf(raw) !== hash) throw new ConflictException('CONFIDENTIALITY_CHANGED');
    if (row.confidentialityAcceptedHash !== hash) {
      const now = new Date();
      await this.prisma.$transaction(async (tx) => {
        const updated = await tx.stageAssignment.updateMany({ where: { id: row.id, confidentialityText: row.confidentialityText }, data: { confidentialityAcceptedHash: hash, confidentialityAcceptedAt: now } });
        if (updated.count !== 1) throw new ConflictException('CONFIDENTIALITY_CHANGED');
        await tx.projectEvent.create({ data: { projectId, actorUserId: userId, type: 'specialist_confidentiality_accepted', stageKey: row.stage.stageKey, details: { assignmentId: row.id, hash } } });
      });
    }
    return { data: { assignmentId: row.id, stageKey: row.stage.stageKey } };
  }
}
