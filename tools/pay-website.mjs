// Pays a pre-prod booking on the website with a sandbox card, the way it is done
// by hand: booking page -> Pay Now -> MoneyHash card form -> Pay -> the Moyasar
// window redirects by itself -> the page shows the paid amount.
//
//   node tools/pay-website.mjs <bookingId> [visa|mada] [--car <carId>] [--lang en|ar]
//
// The card is read from the QA payment file at run time (never stored here):
//   PAYMENT_CONFIG      path to that file (required)
//   WA_CUSTOMER_MOBILE  the test customer who owns the booking, local number (required)
//   WA_BASE_URL         default https://prewebsite.carwah.co; only pre-prod / beta hosts are allowed
// Set them in the shell or in the project's .env (see .env.example).

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

if (fs.existsSync('.env')) process.loadEnvFile('.env');
const required = (name) => {
  const v = process.env[name]?.trim();
  if (!v) {
    console.error(`${name} is not set (in the shell or .env); see the header of tools/pay-website.mjs.`);
    process.exit(2);
  }
  return v;
};

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const car = opt('car', '');
const lang = opt('lang', 'en');
const [bookingId, method = 'visa'] = args;
if (!/^\d+$/.test(bookingId ?? '') || !['visa', 'mada'].includes(method)) {
  console.error('Usage: node tools/pay-website.mjs <bookingId> [visa|mada] [--car <carId>] [--lang en|ar]');
  process.exit(2);
}

const base = process.env.WA_BASE_URL ?? 'https://prewebsite.carwah.co';
const host = new URL(base).hostname;
if (!/^(pre|beta)[\w-]*\.carwah\.co$/.test(host)) {
  console.error(`Refusing to pay on ${host}: only pre-prod / beta websites are allowed.`);
  process.exit(2);
}
const mobile = required('WA_CUSTOMER_MOBILE');

// ---- card from the QA file --------------------------------------------------
function readCard(kind) {
  const file = required('PAYMENT_CONFIG');
  const text = fs.readFileSync(file, 'utf8');
  const section = text.split(/^###\s+/m).find((s) => s.toLowerCase().startsWith(kind));
  if (!section) throw new Error(`No "${kind}" section in ${file}`);
  const field = (label) => {
    const m = section.match(new RegExp(`^-\\s*${label}:\\s*\\[([^\\]]*)\\]`, 'mi'));
    if (!m || !m[1].trim()) throw new Error(`"${label}" is missing for ${kind} in ${file}`);
    return m[1].trim();
  };
  return {
    number: field('Card Number').replace(/\s+/g, ''),
    name: field('Cardholder Name'),
    expiry: field('Expiry Date'),
    cvv: field('CVV'),
  };
}
const card = readCard(method);

// ---- browser ----------------------------------------------------------------
const profile = path.resolve('.cache/wa-pay-profile');
// Turn off Chrome's own "Save card?" / address bubbles in this profile: they
// are browser UI the script cannot click, and a card must never be saved.
{
  const prefsFile = path.join(profile, 'Default', 'Preferences');
  fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
  let prefs = {};
  try { prefs = JSON.parse(fs.readFileSync(prefsFile, 'utf8')); } catch {}
  prefs.autofill = { ...(prefs.autofill ?? {}), credit_card_enabled: false, profile_enabled: false, enabled: false };
  prefs.credentials_enable_service = false;
  prefs.profile = { ...(prefs.profile ?? {}), password_manager_enabled: false };
  fs.writeFileSync(prefsFile, JSON.stringify(prefs));
}
const context = await chromium.launchPersistentContext(profile, {
  args: ['--disable-features=AutofillCreditCardUpload,AutofillEnableAccountWalletStorage,AutofillCreditCardAuthentication'],
  headless: false,
  viewport: { width: 1280, height: 900 },
  locale: lang === 'ar' ? 'ar-SA' : 'en-US',
});
const page = context.pages()[0] ?? (await context.newPage());
page.setDefaultTimeout(30_000);

const bookingUrl = `${base}/${lang}/car-details?${car ? `car=${car}&` : ''}bookingId=${bookingId}`;
const step = (s) => console.log(`[pay ${bookingId}] ${s}`);

async function signInIfNeeded() {
  const login = page.getByRole('button', { name: /^(login|تسجيل الدخول)$/i }).first();
  if (!(await login.isVisible().catch(() => false))) return;
  step(`signing in as ${mobile}`);
  await login.click();
  const tel = page.locator('input[type="tel"]').first();
  await tel.click();
  await tel.press('End');
  await tel.pressSequentially(mobile);
  await page.getByText(/verify via sms|التحقق عبر الرسائل|رسالة نصية/i).first().click().catch(() => {});
  await page.getByRole('button', { name: /^(login|تسجيل الدخول)$/i }).last().click();
  // pre-prod fills the OTP by itself
  await page.getByText(/4-digits code|رمز/i).first().waitFor();
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /^(login|تسجيل الدخول)$/i }).last().click();
  await login.waitFor({ state: 'hidden' });
}

// The card form is MoneyHash's embed/payment frame (Pay button) holding the
// vault-form frame (card_number, expiry, cvv, card_holder_name).
async function frameAt(label, urlPart) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const f = page.frames().find((fr) => fr.url().includes(urlPart));
    if (f) return f;
    await page.waitForTimeout(500);
  }
  throw new Error(`Card form: the ${label} frame (${urlPart}) did not load`);
}

const payNow = () => page.getByText(/^(pay now|ادفع الآن|إدفع الأن|ادفع الان)$/i).first();
// Paid = the page shows a paid amount and offers no Pay Now. (A booking with
// an unpaid payment order shows both, so the paid amount alone is not enough.)
async function paidAmountShown() {
  const paid = await page.getByText(/paid amount|المبلغ المدفوع/i).first().isVisible().catch(() => false);
  const due = await payNow().isVisible().catch(() => false);
  return paid && !due;
}

try {
  step(`opening ${bookingUrl}`);
  await page.goto(bookingUrl);
  await page.waitForLoadState('networkidle').catch(() => {});
  await signInIfNeeded();
  await page.goto(bookingUrl);
  await page.waitForLoadState('networkidle').catch(() => {});

  if (await paidAmountShown()) {
    step('already paid, nothing to do');
    process.exitCode = 0;
  } else {
    const pay = payNow();
    await pay.scrollIntoViewIfNeeded();
    await pay.click();
    step('Pay Now pressed, waiting for the card form');

    const embed = await frameAt('payment', 'embed.moneyhash.io/embed/payment/');
    const vault = await frameAt('card', 'vault-form.moneyhash.io/card/form');
    const checkout = embed.url().match(/embed\/payment\/([^?]+)/)?.[1];
    step(`card form loaded (checkout ${checkout})`);

    const type = async (id, value) => {
      const input = vault.locator(`#${id}`);
      await input.waitFor({ state: 'visible' });
      await input.click();
      await input.pressSequentially(value, { delay: 40 });
    };
    await type('card_number', card.number);
    await type('expiry', card.expiry.replace('/', ''));
    await type('cvv', card.cvv);
    await type('card_holder_name', card.name);
    step(`${method} card filled from the QA file`);

    // Watch every window the payment opens; a real one goes to the gateway
    // (moyasar / hyperpay) and ends on moneyhash ...result?status=...
    let result = '';
    let reachedGateway = false;
    const windows = [];
    let acsSubmitted = false;
    // Moyasar's test 3DS page: choose "(Y) ... Successful" and press Submit
    const answerAcs = async (win) => {
      if (acsSubmitted) return;
      acsSubmitted = true;
      try {
        await win.waitForLoadState('domcontentloaded');
        const select = win.locator('select').first();
        await select.waitFor({ state: 'visible', timeout: 15_000 });
        const success = await select.locator('option').evaluateAll((opts) =>
          (opts.find((o) => /^\s*\(Y\)/.test(o.textContent)) ?? opts.find((o) => /success/i.test(o.textContent)))?.value);
        if (success !== undefined) await select.selectOption(success);
        await win.getByRole('button', { name: /^submit$/i }).click();
        step('3DS emulator: chose "(Y) Authentication Successful" and pressed Submit');
      } catch (e) {
        acsSubmitted = false;
        step(`3DS emulator could not be answered: ${e.message.split('\n')[0]}`);
      }
    };
    context.on('page', (win) => {
      windows.push(win);
      win.on('framenavigated', (f) => {
        if (f !== win.mainFrame()) return;
        const u = f.url();
        if (u && u !== 'about:blank') step(`gateway window: ${u.split('?')[0].slice(0, 90)}`);
        if (/moyasar|hyperpay|oppwa|3ds|acs/i.test(u)) reachedGateway = true;
        if (/acs_emulator/i.test(u)) answerAcs(win);
        const m = u.match(/[?&]status=([A-Z_]+)/i);
        if (m) result = m[1];
      });
    });

    const submit = embed.locator('button[type="submit"]').filter({ hasText: /^\s*(pay|ادفع)/i }).first();
    const noSave = embed.getByRole('button', { name: /continue without saving|المتابعة بدون حفظ|بدون حفظ/i });
    await submit.click();
    step('Pay pressed');

    // MoneyHash may ask "Proceed without saving your card?" - never save the
    // card; that answer only closes the question, so Pay is pressed again.
    if (await noSave.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true, () => false)) {
      await noSave.click();
      step('answered "Continue without saving"');
      await noSave.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
      await page.screenshot({ path: `test-results/pay-${bookingId}-after-continue.png` }).catch(() => {});

      // Press Pay again until the gateway is reached. Each try waits for the
      // button to be ready, then uses a stronger way to press it.
      const buttonState = () =>
        submit
          .evaluate((b) => `"${b.textContent.trim()}" disabled=${b.disabled} busy=${b.getAttribute('aria-busy') ?? '-'} class=${b.className}`)
          .catch((e) => `unreadable (${e.message.split('\n')[0]})`);
      const ways = [
        ['click', () => submit.click({ timeout: 10_000 })],
        ['Enter key', async () => { await submit.focus(); await submit.press('Enter'); }],
        ['DOM click', () => submit.evaluate((b) => b.click())],
      ];
      for (const [how, press] of ways) {
        if (reachedGateway || result) break;
        // wait up to 20s for the button to be visible and enabled again
        for (let i = 0; i < 20; i++) {
          if (reachedGateway || result) break;
          const ready = (await submit.isVisible().catch(() => false)) && (await submit.isEnabled().catch(() => false));
          if (ready) break;
          await page.waitForTimeout(1000);
        }
        if (reachedGateway || result) break;
        step(`Pay button before ${how}: ${await buttonState()}`);
        try {
          await press();
          step(`Pay pressed again (${how})`);
        } catch (e) {
          step(`Pay could not be pressed (${how}): ${e.message.split('\n')[0]}`);
        }
        // give the gateway window up to 10s to appear
        for (let i = 0; i < 10 && !reachedGateway && !result; i++) await page.waitForTimeout(1000);
      }
      if (!reachedGateway && !result) {
        await page.screenshot({ path: `test-results/pay-${bookingId}-pay-not-taken.png` }).catch(() => {});
        throw new Error('Pay was pressed again 3 ways but the gateway never opened (see pay-*-pay-not-taken.png)');
      }
    }

    step('waiting for the gateway');
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      for (const w of windows) if (!w.isClosed() && /acs_emulator/i.test(w.url())) await answerAcs(w);
      if (result && windows.every((w) => w.isClosed())) break;
      if (await paidAmountShown()) break;
      await page.waitForTimeout(1000);
    }
    step(`gateway ${reachedGateway ? 'reached' : 'NOT reached'}${result ? `, status ${result}` : ', no status returned'}`);
    // The booking takes a while to pick up the payment: refresh the page
    // every 5s for up to 90s until it shows the paid amount.
    let paid = false;
    for (let attempt = 1; attempt <= 18 && !paid; attempt++) {
      await page.waitForTimeout(5000);
      await page.reload();
      await page.waitForLoadState('networkidle').catch(() => {});
      paid = await paidAmountShown();
      step(`refresh ${attempt}: ${paid ? 'paid amount shown' : 'not paid yet'}`);
    }
    if (paid) {
      step('PAID: the booking page shows the paid amount');
    } else {
      step('NOT confirmed after 90s of refreshing: the booking page does not show a paid amount');
      await page.screenshot({ path: `test-results/pay-${bookingId}-not-confirmed.png` }).catch(() => {});
      process.exitCode = 1;
    }
  }
} catch (e) {
  step(`FAILED: ${e.message}`);
  await page.screenshot({ path: `test-results/pay-${bookingId}-failed.png` }).catch(() => {});
  process.exitCode = 1;
} finally {
  await context.close();
}
