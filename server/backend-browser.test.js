/** Verify one persisted checkout across independent customer and restaurant browsers. */
import { test } from 'node:test';
import { chromium, expect } from '@playwright/test';

test('AC-01 and AC-02: staff progression updates the same persisted customer order', async () => {
  const baseURL = process.env.TEST_BROWSER_URL ?? 'http://localhost:5173';
  const browser = await chromium.launch();
  try {
    const customer = await browser.newPage({ baseURL, viewport: { width: 375, height: 850 } });
    const staff = await browser.newPage({ baseURL, viewport: { width: 1440, height: 1000 } });
    const login = async (page, email) => {
      await page.goto('/#/login');
      await page.getByLabel('Email', { exact: true }).fill(email);
      await page.getByLabel('Password', { exact: true }).fill('demo1234');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    };
    await login(customer, 'salma.demo@aucegypt.edu');
    await login(staff, 'lina.staff@aucegypt.edu');
    await customer.getByRole('link').filter({ hasText: 'Nile Bean Café' }).click();
    await customer.getByRole('button', { name: 'Add Iced Latte', exact: true }).click();
    await customer.getByRole('button', { name: /Add to cart/ }).click();
    await customer.getByRole('link', { name: /Checkout/ }).click();
    await customer.getByRole('button', { name: /Pay/ }).click();
    await expect(customer).toHaveURL(/#\/orders\/ord-\d+/);
    await customer.reload();
    const ahead = customer.getByTestId('orders-ahead');
    await expect(ahead).toBeVisible();
    const count = Number(await ahead.textContent());
    await expect(staff.getByTestId('queue-list')).toBeVisible();
    const ready = staff.getByRole('button', { name: 'Mark Ready' });
    await ready.click();
    await expect(ahead).toHaveText(String(Math.max(0, count - 1)), { timeout: 12000 });
    await expect(customer.getByRole('heading', { level: 1 })).toBeVisible();
    const fits = await customer.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    expect(fits).toBe(true);
  } finally {
    await browser.close();
  }
});
