// The short path of «Онлайн-запись»: one screen asks only what nobody but the owner knows — services, hours, who they are.
// From these facts the usual stage results are made, so the short path and the full plan never tell different stories.
import { tr } from '../i18n/i18n.js';
import { ArtifactValidationError, type Brief, type Offer, type Story } from './artifacts.js';
import { TIMEZONES, defaultRules, hoursText, slotsFor, weekdayShort, workHours, type Busy, type Schedule, type WorkHours } from './schedule.js';

/** Answers to the «booking_cancel» situation and the hours they mean in the schedule. */
export const CANCEL_HOURS = { hours_24: 24, hours_3: 3, anytime: 0 } as const;
export type CancelRule = keyof typeof CANCEL_HOURS;
export interface QuickService { name: string; price: number | null; minutes: number }
export interface QuickFacts {
  businessName: string; whatYouDo: string; audience: string; city: string | null; phone: string | null;
  services: QuickService[];
  /** Monday first; null is a day off. */
  week: Array<WorkHours | null>;
  timezone: string;
  /** Until when a client may cancel: the owner's rule, asked because the process stage is not accepted without it. */
  cancel: CancelRule | null;
}
/** A trial booking made on the short path: it takes the time there, never on a published site. */
export interface TrialBooking { id: string; service: string; startsAt: string; endsAt: string }
export interface QuickStart { facts: QuickFacts; trials: TrialBooking[] }

export const QUICK_LIMITS = { services: 12, trials: 20, maxPrice: 10_000_000 };
export const QUICK_MASTER = 'm1';

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function line(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new ArtifactValidationError(`FIELD_INVALID:${field}`);
  const clean = value.replace(/[\u0000-\u001f]/g, ' ').trim();
  if (clean.length > max) throw new ArtifactValidationError(`FIELD_TOO_LONG:${field}`);
  return clean;
}

export function emptyFacts(name: string, whatYouDo: string): QuickFacts {
  const day = { from: '10:00', to: '19:00' };
  return {
    businessName: name.slice(0, 80), whatYouDo: whatYouDo.slice(0, 400), audience: '', city: null, phone: null, services: [],
    week: [{ ...day }, { ...day }, { ...day }, { ...day }, { ...day }, { ...day }, null], timezone: TIMEZONES[0].id, cancel: null,
  };
}

/** Unfinished facts are fine — the screen saves as the owner types; a row without a name is dropped. */
export function normalizeFacts(raw: unknown): QuickFacts {
  if (!isRecord(raw) || !Array.isArray(raw.services) || !Array.isArray(raw.week) || raw.week.length !== 7) throw new ArtifactValidationError('ARTIFACT_INVALID');
  if (raw.services.length > QUICK_LIMITS.services) throw new ArtifactValidationError('FIELD_TOO_MANY:services');
  const services = raw.services.map((item, index) => {
    if (!isRecord(item)) throw new ArtifactValidationError(`FIELD_INVALID:services.${index}`);
    const price = item.price ?? null;
    if (price !== null && (typeof price !== 'number' || !Number.isInteger(price) || price < 0 || price > QUICK_LIMITS.maxPrice)) throw new ArtifactValidationError(`FIELD_INVALID:services.${index}.price`);
    if (typeof item.minutes !== 'number' || !Number.isInteger(item.minutes) || item.minutes < 10 || item.minutes > 480 || item.minutes % 5) throw new ArtifactValidationError(`FIELD_INVALID:services.${index}.minutes`);
    return { name: line(item.name, `services.${index}.name`, 80), price: price as number | null, minutes: item.minutes };
  }).filter((service) => service.name);
  if (new Set(services.map((service) => service.name.toLowerCase())).size !== services.length) throw new ArtifactValidationError('FIELD_DUPLICATE:services');
  if (!TIMEZONES.some((zone) => zone.id === raw.timezone)) throw new ArtifactValidationError('FIELD_INVALID:timezone');
  return {
    businessName: line(raw.businessName, 'businessName', 80), whatYouDo: line(raw.whatYouDo, 'whatYouDo', 400), audience: line(raw.audience, 'audience', 300),
    city: line(raw.city, 'city', 80) || null, phone: line(raw.phone, 'phone', 30) || null,
    services, week: raw.week.map((day, index) => (day === null ? null : workHours(day, `week.${index}`))), timezone: raw.timezone as string,
    cancel: typeof raw.cancel === 'string' && raw.cancel in CANCEL_HOURS ? raw.cancel as CancelRule : null,
  };
}

export function readQuickStart(stored: unknown): QuickStart | null {
  if (!isRecord(stored)) return null;
  try {
    const trials = Array.isArray(stored.trials) ? stored.trials.filter((item): item is TrialBooking => isRecord(item) && ['id', 'service', 'startsAt', 'endsAt'].every((key) => typeof item[key] === 'string')) : [];
    return { facts: normalizeFacts(stored.facts), trials };
  } catch { return null; }
}

/** What still keeps the booking page from opening («booking») or the site from being put together («site»). */
export function quickIssues(facts: QuickFacts): Array<{ key: keyof QuickFacts; need: 'booking' | 'site'; message: string }> {
  const issues: Array<{ key: keyof QuickFacts; need: 'booking' | 'site'; message: string }> = [];
  if (!facts.services.length) issues.push({ key: 'services', need: 'booking', message: tr('Добавьте первую услугу.') });
  if (facts.week.every((day) => day === null)) issues.push({ key: 'week', need: 'booking', message: tr('Отметьте хотя бы один рабочий день.') });
  else {
    const span = Math.max(...facts.week.map((day) => (day ? longest(day) : 0)));
    const tooLong = facts.services.find((service) => service.minutes > span);
    if (tooLong) issues.push({ key: 'week', need: 'booking', message: tr('«{0}» не помещается в рабочий день: увеличьте часы или сократите услугу.', [tooLong.name]) });
  }
  if (!facts.businessName) issues.push({ key: 'businessName', need: 'site', message: tr('Напишите, как вы называетесь.') });
  if (!facts.whatYouDo) issues.push({ key: 'whatYouDo', need: 'site', message: tr('Напишите, чем вы занимаетесь.') });
  if (!facts.audience) issues.push({ key: 'audience', need: 'site', message: tr('Напишите, кто ваши клиенты.') });
  if ((facts.phone ?? '').replace(/\D/g, '').length < 5) issues.push({ key: 'phone', need: 'site', message: tr('Укажите телефон: он нужен для связи и для страницы о личных данных.') });
  if (!facts.cancel) issues.push({ key: 'cancel', need: 'site', message: tr('Решите, до какого срока клиент может отменить запись.') });
  return issues;
}
const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
const longest = (day: WorkHours) => (day.breakFrom && day.breakTo ? Math.max(minutes(day.breakFrom) - minutes(day.from), minutes(day.to) - minutes(day.breakTo)) : minutes(day.to) - minutes(day.from));

export const priceText = (price: number | null): string | null => (price === null ? null : `${String(price).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} ₸`);

/** «Пн–Сб 10:00–19:00»: days with the same hours in a row are joined. */
export function weekText(week: QuickFacts['week']): string {
  const parts: string[] = [];
  for (let start = 0; start < 7;) {
    const hours = week[start];
    let end = start;
    while (end < 6 && JSON.stringify(week[end + 1]) === JSON.stringify(hours)) end += 1;
    if (hours) parts.push(`${weekdayShort(start)}${end > start ? `–${weekdayShort(end)}` : ''} ${hoursText(hours)}`);
    start = end + 1;
  }
  return parts.join('; ').slice(0, 120);
}

export const quickStory = (facts: QuickFacts, intro: string | null): Story => ({
  name: facts.businessName, essence: facts.whatYouDo.slice(0, 200), audience: facts.audience, problem: tr('Клиентам нужен простой способ записаться онлайн на свободное время.'),
  story: intro?.slice(0, 3000) || null, materials: null,
});
export const quickBrief = (facts: QuickFacts): Brief => ({
  businessName: facts.businessName, whatYouDo: facts.whatYouDo, audience: facts.audience, city: facts.city, mainAction: 'call', phone: facts.phone,
  messenger: null, email: null, address: null, tone: 'friendly',
});
export const quickOffer = (facts: QuickFacts): Offer => ({ services: facts.services.map((service) => ({ name: service.name, description: null, price: priceText(service.price) })), hours: weekText(facts.week) || null });
export const quickSchedule = (facts: QuickFacts): Schedule => ({
  timezone: facts.timezone, services: facts.services.map(({ name, minutes: length }) => ({ name, minutes: length })),
  masters: [{ key: QUICK_MASTER, name: tr('Мастер'), services: [], week: facts.week }], rules: { ...defaultRules, ...(facts.cancel ? { cancelHours: CANCEL_HOURS[facts.cancel] } : {}) },
});

/** What the platform decides for the owner on the short path; shown before the site is put together. */
export function quickAssumptions(): string[] {
  return [
    tr('Один мастер делает все услуги.'),
    tr('Записаться можно не позже чем за {0} ч и не дальше чем на {1} дней вперёд.', [defaultRules.minNoticeHours, defaultRules.horizonDays]),
    tr('Тексты — по шаблону из ваших ответов, дружелюбный тон, обращение на «вы».'),
    tr('Цвета и шрифт — стандартные, их можно сменить одним нажатием.'),
    tr('Разбор идеи, предложения функций, концепция и путь клиента пропускаются: к ним можно вернуться.'),
  ];
}

/** The master a trial booking goes to: the first one who does the service. */
export const trialMaster = (schedule: Schedule, service: string): string | null => schedule.masters.find((master) => !master.services.length || master.services.includes(service))?.key ?? null;
export const trialSlots = (schedule: Schedule, trials: TrialBooking[], service: string, day: string, now: Date) => {
  const master = trialMaster(schedule, service);
  return master ? slotsFor(schedule, service, master, day, busyOf(schedule, trials), now) : [];
};
export function busyOf(schedule: Schedule, trials: TrialBooking[]): Busy[] {
  return trials.flatMap((trial) => {
    const masterKey = trialMaster(schedule, trial.service);
    return masterKey ? [{ masterKey, startsAt: new Date(trial.startsAt), endsAt: new Date(trial.endsAt) }] : [];
  });
}
