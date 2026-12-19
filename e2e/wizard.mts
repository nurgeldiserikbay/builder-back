// The «Новый проект» wizard in a real browser, phone-sized: what the owner types must never be lost, an old recommendation must
// never decide the type, and the plan limit is told before the work, not after it. Needs only the API, the site and the mail
// stand-in (see e2e/README.md); no AI. Run: npm run e2e:wizard
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, type Page } from 'playwright-core';

const SITE = process.env.E2E_SITE_URL ?? 'http://localhost:3000';
const MAIL = process.env.E2E_MAIL_URL ?? 'http://127.0.0.1:4555';
const CHROME = process.env.E2E_CHROME ?? '/usr/bin/google-chrome';
const OUT = new URL('./out/', import.meta.url);
const password = 'E2e-owner-pass-2026';
const SALON = 'Салон красоты в Алматы. Нужна запись к мастеру и магазин косметики, без личного кабинета.';

await mkdir(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ru-RU' });
const page: Page = await context.newPage();
const pageErrors: string[] = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
let failed = 0;

async function step(name: string, run: () => Promise<void>) {
  if (failed) { console.log(`· ${name} — не запускался`); return; }
  try { await run(); console.log(`✓ ${name}`); } catch (error) {
    failed += 1;
    console.log(`✗ ${name} — ${error instanceof Error ? error.message.split('\n').slice(0, 3).join(' ') : String(error)}`);
    await page.screenshot({ path: new URL('wizard.png', OUT).pathname, fullPage: true }).catch(() => undefined);
  }
}
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const next = () => button('Дальше');
const answer = (question: RegExp, value: 'Да' | 'Нет') => page.getByRole('radiogroup', { name: question }).getByRole('radio', { name: value, exact: true });
const accounts = /личный кабинет/;

async function signUp() {
  const email = `wizard-${Date.now()}@e2e.test`;
  await page.goto(`${SITE}/login`, { waitUntil: 'networkidle' });
  await button(/Зарегистрироваться/).click();
  await page.getByLabel(/Почта|Email/i).first().fill(email);
  await page.getByLabel(/Пароль/i).first().fill(password);
  await page.locator('label').filter({ hasText: /оферт/i }).locator('input[type=checkbox]').check();
  await page.getByRole('button', { name: /Создать аккаунт|Зарегистрироваться/ }).last().click();
  let link = '';
  for (let i = 0; i < 20 && !link; i += 1) {
    const response = await fetch(`${MAIL}/last?to=${encodeURIComponent(email)}`);
    const letter = response.ok ? await response.json() as { html: string; text: string } : null;
    link = /https?:\/\/[^\s"'<>]+verify-email[^\s"'<>]*/.exec(`${letter?.text} ${letter?.html}`)?.[0]?.replace(/&amp;/g, '&') ?? '';
    if (!link) await page.waitForTimeout(500);
  }
  assert.ok(link, 'письмо с подтверждением не пришло');
  await page.goto(link.replace(/^https?:\/\/[^/]+/, SITE), { waitUntil: 'networkidle' });
  await page.goto(`${SITE}/login`, { waitUntil: 'networkidle' });
  await page.getByLabel(/Почта|Email/i).first().fill(email);
  await page.getByLabel(/Пароль/i).first().fill(password);
  await page.getByRole('button', { name: /^Войти/ }).last().click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 20_000 });
}
async function openWizard() {
  await page.goto(`${SITE}/projects?new=1`, { waitUntil: 'networkidle' });
  await page.getByLabel('О вашем деле').waitFor();
}

await step('Главная помещается в экран', async () => {
  for (const locale of ['ru', 'en', 'kk', 'ar']) {
    await context.addCookies([{ name: 'bp_locale', value: locale, url: SITE }]);
    for (const width of [320, 360, 390, 412]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(SITE, { waitUntil: 'load' });
      const real = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(real <= width, `${locale}, ${width} px: ширина страницы ${real}`);
    }
  }
  await context.addCookies([{ name: 'bp_locale', value: 'ru', url: SITE }]);
  await page.setViewportSize({ width: 390, height: 844 });
});

await step('Регистрация', signUp);

await step('«Без личного кабинета» не выбирает кабинет', async () => {
  await openWizard();
  await page.getByLabel('О вашем деле').fill(SALON);
  await next().click();
  await answer(/записываются/, 'Да').and(page.locator('[aria-checked=true]')).waitFor();
  assert.equal(await answer(accounts, 'Да').getAttribute('aria-checked'), 'false');
  assert.ok(await next().isDisabled(), 'без ответа про кабинет нельзя идти дальше');
  await answer(accounts, 'Нет').click();
  await page.getByText('Онлайн-запись к мастеру', { exact: true }).waitFor();
  await page.getByText(/Каталог с корзиной и заказами в этот проект не войдёт/).waitFor();
});

await step('Пока новая рекомендация не пришла, старая не действует', async () => {
  await page.route('**/journey/type-suggestion', async (route) => { await new Promise((resolve) => setTimeout(resolve, 2500)); await route.continue().catch(() => undefined); });
  await answer(accounts, 'Да').click();
  assert.equal(await answer(accounts, 'Да').getAttribute('aria-checked'), 'true', 'ответ виден сразу');
  assert.ok(await next().isDisabled(), '«Дальше» закрыта, пока подбираем');
  await answer(accounts, 'Нет').click();
  assert.ok(await next().isDisabled());
  await page.getByText('Онлайн-запись к мастеру', { exact: true }).waitFor();
  await page.unroute('**/journey/type-suggestion');
  await page.route('**/journey/type-suggestion', (route) => route.abort());
  await answer(accounts, 'Да').click();
  await page.getByRole('alert').getByRole('button', { name: 'Повторить' }).waitFor();
  assert.ok(await next().isDisabled(), 'после ошибки тип не выбран');
  await page.unroute('**/journey/type-suggestion');
  await answer(accounts, 'Нет').click();
  await page.getByText('Онлайн-запись к мастеру', { exact: true }).waitFor();
});

await step('Обновление страницы и шаг назад ничего не стирают', async () => {
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText('Онлайн-запись к мастеру', { exact: true }).waitFor();
  assert.equal(await answer(accounts, 'Нет').getAttribute('aria-checked'), 'true');
  await button('Назад').click();
  assert.equal(await page.getByLabel('О вашем деле').inputValue(), SALON);
  await next().click();
  await page.getByText('Онлайн-запись к мастеру', { exact: true }).waitFor();
  await next().click();
  await page.getByLabel('Название проекта').fill('Салон Айна');
  await page.getByRole('radio', { name: 'English' }).click();
  await page.reload({ waitUntil: 'networkidle' });
  assert.equal(await page.getByLabel('Название проекта').inputValue(), 'Салон Айна');
  assert.equal(await page.getByRole('radio', { name: 'English' }).getAttribute('aria-checked'), 'true');
  await page.getByRole('radio', { name: 'Русский' }).click();
});

await step('Итог перед созданием и чистый мастер после него', async () => {
  await next().click();
  await page.getByText(/может не хватить: до \d+/).waitFor();
  await page.getByText(/Каталог с корзиной и заказами в этот проект не войдёт/).waitFor();
  await page.screenshot({ path: new URL('wizard-summary.png', OUT).pathname, fullPage: true });
  await button('Создать проект').click();
  await page.waitForURL(/\/projects\/[0-9a-f-]+$/, { timeout: 20_000 });
  await page.goto(`${page.url()}/stages/story`, { waitUntil: 'networkidle' });
  await page.getByText('Мы заполнили черновик за вас').waitFor();
  assert.equal(await page.getByText('Есть несохранённые изменения').count(), 0);
  await openWizard();
  assert.equal(await page.getByLabel('О вашем деле').inputValue(), '');
});

await step('Лимит тарифа виден до начала, отказ сервера — у кнопки', async () => {
  const fill = async (name: string) => {
    await page.getByLabel('О вашем деле').fill('Ремонт квартир под ключ, работаем по всему городу.');
    await button('Я знаю, какой сайт нужен — выбрать самому').click();
    await page.getByRole('button', { name: /^Одностраничный сайт/ }).click();
    await next().click();
    await page.getByLabel('Название проекта').fill(name);
    await next().click();
  };
  await fill('Ремонт');
  await button('Создать проект').click();
  await page.waitForURL(/\/projects\/[0-9a-f-]+$/, { timeout: 20_000 });
  await openWizard();
  await page.getByText('Занято мест для проектов: 2 из 2.').waitFor();
  await fill('Третий');
  assert.ok(await button('Создать проект').isDisabled());
  // The page believes there is a place (another tab took it): the server refuses, and the reason is on screen and focused.
  await page.route('**/me/plan', (route) => route.abort());
  await page.reload({ waitUntil: 'networkidle' });
  await button('Создать проект').click();
  const alert = page.getByRole('alert').filter({ hasText: /тариф/i });
  await alert.waitFor();
  await page.waitForTimeout(300);
  const box = (await alert.boundingBox())!;
  assert.ok(box.y >= 0 && box.y + box.height <= 844, `сообщение вне экрана: y=${Math.round(box.y)}`);
  assert.ok(await alert.evaluate((node) => node === document.activeElement), 'фокус на сообщении');
  await page.unroute('**/me/plan');
  await page.goto(`${SITE}/account/plan`, { waitUntil: 'networkidle' });
  await page.goto(`${SITE}/projects`, { waitUntil: 'networkidle' });
  await page.getByText('Третий', { exact: true }).waitFor();
});

await step('Сбой входящих не выглядит как «всё решено»', async () => {
  await button('Выбрать проект для архива').click();
  await page.route('**/me/inbox', (route) => route.abort());
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText('не удалось загрузить').waitFor();
  assert.equal(await page.getByText('всё решено').count(), 0);
  await page.unroute('**/me/inbox');
  await button('Повторить').click();
  await page.getByText(/всё решено|в \d+ проектах/).waitFor();
});

await step('Другой аккаунт на том же устройстве не видит черновик', async () => {
  await context.clearCookies({ name: /^(?!bp_locale)/ });
  await signUp();
  await openWizard();
  assert.equal(await page.getByLabel('О вашем деле').inputValue(), '');
});

await step('Нет ошибок в консоли страницы', async () => { assert.deepEqual(pageErrors, []); });
await browser.close();
if (failed) process.exit(1);
