import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, NotFoundException, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { AuthGuard } from '../auth/auth.guard.js';
import { PublishingService } from './publishing.service.js';
import { TelegramLinkService } from './telegram-link.service.js';
import { MastersService } from './masters.service.js';
import { QuickEditService } from './quick-edit.service.js';
import { BookingAdminService } from './booking-admin.service.js';

function body(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('INVALID_REQUEST_BODY');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((field) => !fields.includes(field))) throw new BadRequestException('UNKNOWN_FIELD');
  return record;
}
function slugParam(value: unknown): string {
  if (typeof value !== 'string' || value.length > 60) throw new BadRequestException('INVALID_SLUG');
  return value.trim().toLowerCase();
}

@Controller()
export class PublishingController {
  constructor(private readonly publishing: PublishingService, private readonly telegram: TelegramLinkService, private readonly bookingAdmin: BookingAdminService) {}

  @Get('projects/:projectId/publication')
  @UseGuards(AuthGuard)
  status(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.publishing.status(request.user.id, projectId);
  }

  @Get('projects/:projectId/publication/slug-check')
  @UseGuards(AuthGuard)
  checkSlug(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Query('slug') slug?: string) {
    return this.publishing.checkSlug(request.user.id, projectId, slugParam(slug));
  }

  @Post('projects/:projectId/publication')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  publish(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    const input = body(raw, ['slug', 'confirm']);
    if (input.confirm !== true) throw new BadRequestException('PUBLISH_CONFIRMATION_REQUIRED');
    return this.publishing.publish(request.user.id, projectId, { slug: slugParam(input.slug), confirm: true });
  }

  @Get('projects/:projectId/publication/history')
  @UseGuards(AuthGuard)
  history(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.publishing.history(request.user.id, projectId);
  }

  @Post('projects/:projectId/publication/rollback')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  rollback(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    const input = body(raw, ['versionId', 'confirm']);
    return this.publishing.rollback(request.user.id, projectId, { versionId: input.versionId, confirm: input.confirm });
  }

  @Post('projects/:projectId/publication/unpublish')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  unpublish(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.publishing.unpublish(request.user.id, projectId);
  }

  /** «Готов ли бизнес принимать клиентов?»: the launch check with links to fix each point. */
  @Get('projects/:projectId/publication/readiness')
  @UseGuards(AuthGuard)
  readiness(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.publishing.readiness(request.user.id, projectId);
  }

  /** A test request to the owner through the real notification channels. */
  @Post('projects/:projectId/publication/test-lead')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  testLead(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.publishing.testLead(request.user.id, projectId);
  }

  @Post('projects/:projectId/publication/settings')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  settings(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    const input = body(raw, ['notifyTelegram', 'notifyEmail', 'formQuestion']);
    if (typeof input.notifyTelegram !== 'boolean' || typeof input.notifyEmail !== 'boolean') throw new BadRequestException('INVALID_SETTINGS');
    if (input.formQuestion !== undefined && typeof input.formQuestion !== 'boolean') throw new BadRequestException('INVALID_SETTINGS');
    return this.publishing.settings(request.user.id, projectId, { notifyTelegram: input.notifyTelegram, notifyEmail: input.notifyEmail, ...(input.formQuestion !== undefined ? { formQuestion: input.formQuestion } : {}) });
  }

  @Post('projects/:projectId/publication/domain')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  setDomain(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    const input = body(raw, ['domain']);
    if (typeof input.domain !== 'string' || input.domain.length > 300) throw new BadRequestException('DOMAIN_INVALID');
    return this.publishing.setDomain(request.user.id, projectId, input.domain);
  }

  @Post('projects/:projectId/publication/domain/check')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  checkDomain(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.publishing.checkDomain(request.user.id, projectId);
  }

  @Delete('projects/:projectId/publication/domain')
  @UseGuards(AuthGuard)
  removeDomain(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.publishing.removeDomain(request.user.id, projectId);
  }

  @Get('projects/:projectId/leads')
  @UseGuards(AuthGuard)
  leads(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Query('cursor') cursor?: string, @Query('limit') rawLimit?: string) {
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('INVALID_LIMIT');
    return this.publishing.leads(request.user.id, projectId, cursor, limit);
  }

  @Delete('projects/:projectId/leads/:leadId')
  @HttpCode(204)
  @UseGuards(AuthGuard)
  async deleteLead(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Param('leadId') leadId: string) {
    await this.publishing.deleteLead(request.user.id, projectId, leadId);
  }

  @Get('projects/:projectId/bookings')
  @UseGuards(AuthGuard)
  bookings(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Query('scope') scope?: string) {
    if (scope !== undefined && scope !== 'upcoming' && scope !== 'past') throw new BadRequestException('INVALID_SCOPE');
    return this.publishing.bookings(request.user.id, projectId, scope ?? 'upcoming');
  }

  @Post('projects/:projectId/bookings/:bookingId/status')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  bookingStatus(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Param('bookingId') bookingId: string, @Body() raw: unknown) {
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).every((key) => key === 'status' || key === 'reason') ? raw as { status?: unknown; reason?: unknown } : {};
    const status = input.status;
    if (status !== 'cancelled_by_owner' && status !== 'done' && status !== 'no_show') throw new BadRequestException('INVALID_STATUS');
    if (input.reason !== undefined && input.reason !== null && (typeof input.reason !== 'string' || input.reason.length > 300)) throw new BadRequestException('INVALID_REASON');
    return this.publishing.setBookingStatus(request.user.id, projectId, bookingId, status, typeof input.reason === 'string' ? input.reason : null);
  }

  /** A booking the owner took by phone or in person (owner or manager); the time is taken on the site at once. */
  @Post('projects/:projectId/bookings')
  @UseGuards(AuthGuard)
  addBooking(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    return this.bookingAdmin.addBooking(request.user.id, projectId, raw);
  }

  /** Free start times on a day for the owner's booking form (no notice period). */
  @Get('projects/:projectId/booking-slots')
  @UseGuards(AuthGuard)
  bookingSlots(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Query('service') service?: string, @Query('master') master?: string, @Query('day') day?: string) {
    return this.bookingAdmin.slots(request.user.id, projectId, { service, master, day });
  }

  /** Closed time from now on: days off, holidays, sick days — for one master or the whole place. */
  @Get('projects/:projectId/booking-blocks')
  @UseGuards(AuthGuard)
  bookingBlocks(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.bookingAdmin.blocks(request.user.id, projectId);
  }

  @Post('projects/:projectId/booking-blocks')
  @UseGuards(AuthGuard)
  addBookingBlock(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    return this.bookingAdmin.addBlock(request.user.id, projectId, raw);
  }

  @Delete('projects/:projectId/booking-blocks/:blockId')
  @UseGuards(AuthGuard)
  removeBookingBlock(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Param('blockId') blockId: string) {
    return this.bookingAdmin.removeBlock(request.user.id, projectId, blockId);
  }

  @Get('projects/:projectId/orders')
  @UseGuards(AuthGuard)
  orders(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Query('scope') scope?: string) {
    if (scope !== undefined && scope !== 'open' && scope !== 'closed') throw new BadRequestException('INVALID_SCOPE');
    return this.publishing.orders(request.user.id, projectId, scope ?? 'open');
  }

  @Post('projects/:projectId/orders/:orderId/status')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  orderStatus(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Param('orderId') orderId: string, @Body() raw: unknown) {
    const status = raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).every((key) => key === 'status') ? (raw as { status?: unknown }).status : undefined;
    if (status !== 'confirmed' && status !== 'done' && status !== 'cancelled_by_owner') throw new BadRequestException('INVALID_STATUS');
    return this.publishing.setOrderStatus(request.user.id, projectId, orderId, status);
  }

  @Get('me/telegram')
  @UseGuards(AuthGuard)
  telegramStatus(@Req() request: AuthenticatedRequest) {
    return this.telegram.status(request.user.id);
  }

  @Post('me/telegram/link')
  @UseGuards(AuthGuard)
  telegramLink(@Req() request: AuthenticatedRequest) {
    return this.telegram.createLink(request.user.id);
  }

  @Delete('me/telegram')
  @HttpCode(204)
  @UseGuards(AuthGuard)
  async telegramUnlink(@Req() request: AuthenticatedRequest) {
    await this.telegram.unlink(request.user.id);
  }

  /** Telegram Bot API webhook; authenticated by the secret token Telegram sends in a header. */
  @Post('telegram/webhook')
  @HttpCode(200)
  async webhook(@Headers('x-telegram-bot-api-secret-token') secret: string | undefined, @Body() update: unknown) {
    const accepted = await this.telegram.handleUpdate(secret, update);
    if (!accepted) throw new NotFoundException();
    return { ok: true };
  }
}

@Controller()
export class MastersController {
  constructor(private readonly masters: MastersService) {}

  @Get('projects/:projectId/masters')
  @UseGuards(AuthGuard)
  list(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.masters.list(request.user.id, projectId);
  }

  @Post('projects/:projectId/masters/:masterKey/invite')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  invite(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Param('masterKey') masterKey: string, @Body() raw: unknown) {
    const input = body(raw, ['email']);
    if (typeof input.email !== 'string') throw new BadRequestException('EMAIL_INVALID');
    if (!/^[a-z0-9]{2,12}$/.test(masterKey)) throw new BadRequestException('MASTER_NOT_FOUND');
    return this.masters.invite(request.user.id, projectId, masterKey, input.email);
  }

  @Delete('projects/:projectId/masters/access/:accessId')
  @UseGuards(AuthGuard)
  revoke(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Param('accessId') accessId: string) {
    return this.masters.revoke(request.user.id, projectId, accessId);
  }

  @Get('master-invites/:token')
  inviteInfo(@Param('token') token: string) {
    return this.masters.inviteInfo(token);
  }

  @Post('master-invites/:token/accept')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  accept(@Req() request: AuthenticatedRequest, @Param('token') token: string) {
    return this.masters.accept(request.user.id, request.user.email, token);
  }

  @Get('me/master-bookings')
  @UseGuards(AuthGuard)
  mine(@Req() request: AuthenticatedRequest) {
    return this.masters.myBookings(request.user.id);
  }

  @Post('me/master-bookings/:bookingId/status')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  mark(@Req() request: AuthenticatedRequest, @Param('bookingId') bookingId: string, @Body() raw: unknown) {
    const input = body(raw, ['status']);
    if (input.status !== 'done' && input.status !== 'no_show') throw new BadRequestException('INVALID_STATUS');
    return this.masters.markVisit(request.user.id, bookingId, input.status);
  }
}

/** «Изменить сайт»: a small change to a live site; nothing reaches the site before the owner confirms. */
@Controller('projects/:projectId/quick-edit')
@UseGuards(AuthGuard)
export class QuickEditController {
  constructor(private readonly quickEdit: QuickEditService) {}

  @Get()
  status(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.quickEdit.status(request.user.id, projectId);
  }

  @Post()
  @HttpCode(200)
  start(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    const input = body(raw, ['request', 'target', 'allowLocked']);
    return this.quickEdit.start(request.user.id, projectId, { request: input.request, target: input.target ?? null, allowLocked: input.allowLocked === true });
  }

  /** New phone, messenger, e-mail or address — no AI; the site is updated in the same call. */
  @Post('contacts')
  @HttpCode(200)
  contacts(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    return this.quickEdit.contacts(request.user.id, projectId, raw);
  }

  /** New prices and stock of existing products (store) — no AI; the site is updated in the same call. */
  @Post('products')
  @HttpCode(200)
  products(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    return this.quickEdit.products(request.user.id, projectId, raw);
  }

  /** New working hours of existing masters (booking) — no AI; the site is updated in the same call. */
  @Post('hours')
  @HttpCode(200)
  hours(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    return this.quickEdit.hours(request.user.id, projectId, raw);
  }

  @Post('confirm')
  @HttpCode(200)
  confirm(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string, @Body() raw: unknown) {
    return this.quickEdit.confirm(request.user.id, projectId, body(raw, ['versionId']).versionId);
  }

  @Post('cancel')
  @HttpCode(200)
  cancel(@Req() request: AuthenticatedRequest, @Param('projectId') projectId: string) {
    return this.quickEdit.cancel(request.user.id, projectId);
  }
}
