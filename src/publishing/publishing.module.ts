import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { JourneyModule } from '../journey/journey.module.js';
import { AnalysisModule } from '../analysis/analysis.module.js';
import { TeamModule } from '../team/team.module.js';
import { TelegramGroupModule } from '../telegram-group/telegram-group.module.js';
import { TelegramBotService } from '../telegram-bot/bot.service.js';
import { MastersController, PublishingController, QuickEditController } from './publishing.controller.js';
import { QuickEditService } from './quick-edit.service.js';
import { MastersService } from './masters.service.js';
import { PublishingService } from './publishing.service.js';
import { TelegramLinkService } from './telegram-link.service.js';
import { BookingAdminService } from './booking-admin.service.js';

@Module({
  imports: [AuthModule, JourneyModule, AnalysisModule, TeamModule, TelegramGroupModule],
  controllers: [PublishingController, MastersController, QuickEditController],
  providers: [PublishingService, TelegramLinkService, TelegramBotService, MastersService, QuickEditService, BookingAdminService],
})
export class PublishingModule {}
