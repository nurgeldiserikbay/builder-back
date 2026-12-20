// Registers a new owner through the site, confirms the e-mail from the mail stand-in and signs in.
import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

const SITE = process.env.E2E_SITE_URL ?? 'http://localhost:3000';
const MAIL = process.env.E2E_MAIL_URL ?? 'http://127.0.0.1:4555';
const password = 'E2e-owner-pass-2026';

export async function signUp(page: Page): Promise<void> {
  const email = `owner-${Date.now()}@e2e.test`;
  await page.goto(`${SITE}/login`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /Зарегистрироваться/ }).click();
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
