// The short path of a booking site on a phone: a service, hours, a trial booking seen by the owner and cancelled, then the
// built site. No AI. Needs the API, the site and the mail stand-in (see e2e/README.md). Run: npm run e2e:booking
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { signUp } from './sign-up.mts';

const SITE = process.env.E2E_SITE_URL ?? 'http://localhost:3000';
const CHROME = process.env.E2E_CHROME ?? '/usr/bin/google-chrome';
const OUT = new URL('./out/', import.meta.url);
await mkdir(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ru-RU' });
const page = await context.newPage();
const pageErrors: string[] = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
let failed = 0;
let project = '';

async function step(name: string, run: () => Promise<void>) {
  if (failed) { console.log(`· ${name} — не запускался`); return; }
  try { await run(); console.log(`✓ ${name}`); } catch (error) {
    failed += 1;
    console.log(`✗ ${name} — ${error instanceof Error ? error.message.split('\n').slice(0, 4).join(' ') : String(error)}`);
    await shot('booking-failed');
  }
}
const shot = (name: string) => page.screenshot({ path: new URL(`${name}.png`, OUT).pathname, fullPage: true }).catch(() => undefined);
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const times = () => page.getByRole('radiogroup', { name: 'Время' }).getByRole('radio');
const saved = () => page.getByText('Сохранено', { exact: true }).waitFor();

await step('Регистрация', () => signUp(page));

await step('Проект «Онлайн-запись» через мастер', async () => {
  await page.goto(`${SITE}/projects?new=1`, { waitUntil: 'networkidle' });
  await page.getByLabel('О вашем деле').fill('Делаю маникюр в Алматы, клиенты записываются ко мне на приём.');
  await button('Дальше').click();
  await page.getByRole('radiogroup', { name: /личный кабинет/ }).getByRole('radio', { name: 'Нет', exact: true }).click();
  const goods = page.getByRole('radiogroup', { name: /прода/i }).getByRole('radio', { name: 'Нет', exact: true });
  if (await goods.getAttribute('aria-checked') !== 'true') await goods.click();
  await page.getByText('Онлайн-запись к мастеру', { exact: true }).waitFor();
  await button('Дальше').click();
  await page.getByLabel('Название проекта').fill('Айна');
  await button('Дальше').click();
  await button('Создать проект').click();
  await page.waitForURL(/\/projects\/[0-9a-f-]+$/, { timeout: 20_000 });
  project = page.url();
});

await step('Первое, что видно, — услуга, без прокрутки', async () => {
  const name = page.getByLabel('Название', { exact: true });
  await name.waitFor();
  const box = (await name.boundingBox())!;
  assert.ok(box.y + box.height < 844 - 70, `поле услуги на y=${Math.round(box.y)}`);
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const wide = await page.evaluate(() => [...document.querySelectorAll('[aria-labelledby=quick-title] *')].filter((node) => node.getBoundingClientRect().right > innerWidth + 1 && !node.closest('[role=tablist], [role=radiogroup]')).length);
    assert.equal(wide, 0, `${width} px: элементы за краем`);
  }
  await shot('booking-setup');
});

await step('Услуга с ценой и страница записи', async () => {
  await page.getByLabel('Название', { exact: true }).fill('Маникюр');
  await page.getByLabel('Цена, ₸').fill('7000');
  await button('Показать страницу записи').click();
  await page.getByText('1 ч · 7 000 ₸').waitFor();
  await times().first().waitFor();
});

let time = '';
let free = 0;
await step('Пробная запись видна владельцу и занимает время', async () => {
  free = await times().count();
  time = (await times().first().innerText()).trim();
  await times().first().click();
  await button(`Записаться на ${time}`).click();
  await page.getByText('Запись получилась').waitFor();
  await page.getByText('пробная запись').waitFor();
  await shot('booking-client');
  // An hour from the first start also covers the next half-hour start.
  assert.ok(await times().count() < free, 'время осталось свободным');
});

await step('Обновление страницы ничего не теряет', async () => {
  await page.reload({ waitUntil: 'networkidle' });
  assert.equal(await page.getByLabel('Название', { exact: true }).inputValue(), 'Маникюр');
  await button('Как видит клиент').click();
  await page.getByText('пробная запись').waitFor();
});

await step('Отмена возвращает время', async () => {
  await button('Отменить').click();
  await page.getByText('пробная запись').waitFor({ state: 'detached' });
  await page.waitForTimeout(700);
  assert.equal(await times().count(), free);
});

await step('Обрыв связи: изменение не пропадает', async () => {
  await button('Настроить').click();
  await page.route('**/quick-start', (route) => (route.request().method() === 'PUT' ? route.abort() : route.continue()));
  await page.getByLabel('Чем занимаетесь').fill('Маникюр и уход за руками');
  await page.getByText('Не сохранено', { exact: true }).waitFor();
  await page.unroute('**/quick-start');
  await button('Повторить').first().click();
  await saved();
});

await step('Сборка ждёт недостающего и собирает сайт', async () => {
  assert.ok(await button('Собрать сайт').isDisabled());
  await page.getByText('Решите, до какого срока').waitFor();
  await page.getByLabel('Кто ваши клиенты').fill('Женщины, которые живут рядом');
  await page.getByLabel('Телефон для клиентов').fill('+7 700 123 45 67');
  await page.getByLabel('Не позже чем за сутки').check();
  await page.getByText('Что решим за вас').click();
  await shot('booking-ready');
  await page.setViewportSize({ width: 1440, height: 900 });
  await shot('booking-desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  await button('Собрать сайт').click();
  await page.waitForURL(/\/stages\/build$/, { timeout: 60_000 });
  await button('Принять этап').waitFor();
  await shot('booking-built');
});

await step('Данные короткого пути — в этапах полного плана', async () => {
  await page.goto(`${project}/stages/schedule`, { waitUntil: 'networkidle' });
  await page.getByText('Маникюр', { exact: true }).first().waitFor();
  await page.goto(project, { waitUntil: 'networkidle' });
  await page.getByText('Что дальше').waitFor();
  assert.equal(await button('Показать страницу записи').count(), 0);
  await page.getByText('Проверить запись как клиент').click();
  await times().first().waitFor();
  await shot('booking-after');
});

await step('Нет ошибок в консоли страницы', async () => { assert.deepEqual(pageErrors, []); });
await browser.close();
if (failed) process.exit(1);
