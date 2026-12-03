import { secondsLeft, type Totp, totpCode } from './totp.js';

/**
 * Signing in with a saved login, in a tab tara-agent opens itself (vault/cdp.ts). The run never sees the
 * tab: the tab-ownership hook keeps runs on the tabs they opened, so neither the page nor its fields reach
 * the model. Steps: open the sign-in page, then up to a few rounds of "find the fields, type what they ask
 * for, submit, wait for the page to change", which covers one-page forms and email → password → code
 * flows alike. The session cookies land in the shared Chrome profile, so the run's own tab is signed in
 * once it reloads.
 *
 * Never retried on its own: a wrong password typed twice can lock an account.
 */

/** A browser tab as the sign-in needs it. */
export interface VaultPage {
  /** The address as the browser reports it (page scripts can't change it). */
  url(): Promise<string>;
  /** Runs an expression in the page and returns its value (JSON). */
  evaluate<T>(expression: string): Promise<T>;
  navigate(url: string): Promise<void>;
  /** Types into the focused element, as a person would (input events included). */
  insertText(text: string): Promise<void>;
  /** Presses each character's key in turn (key down, key up), `delayMs` apart, as a person types. */
  typeKeys(text: string, delayMs: number): Promise<void>;
  click(x: number, y: number): Promise<void>;
  pressEnter(): Promise<void>;
  close(): Promise<void>;
  /** A PNG of the tab, for a failed sign-in's debug file. */
  screenshot?(): Promise<Buffer>;
}

/**
 * Every field on the page, inside open shadow roots too, with what decides whether the vault sees it,
 * plus frames and the page's text: written next to a failed sign-in's screenshot (never field values).
 */
export const DEEP_FIELDS = `(() => {
  const out = [];
  const walk = (root, depth) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.matches('input, textarea, select')) {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        out.push({ type: el.type, name: el.name, id: el.id, maxLength: el.maxLength, size: [Math.round(r.width), Math.round(r.height)], opacity: st.opacity, visibility: st.visibility, readOnly: el.readOnly, disabled: el.disabled, inShadow: depth > 0, placeholder: el.placeholder, aria: el.getAttribute('aria-label') });
      }
      if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
    }
  };
  walk(document, 0);
  return { url: location.origin + location.pathname, inputs: out.slice(0, 40), frames: [...document.querySelectorAll('iframe')].map((f) => (f.src || '').split('?')[0]), text: ((document.body && document.body.innerText) || '').slice(0, 800) };
})()`;

export interface Secrets {
  account?: string;
  password: string;
  totp?: Totp;
  /** Codes typed so far (kept out of what the run is told). */
  codes?: string[];
}

export type SignInStatus =
  /** No sign-in form left after submitting. */
  | 'signed-in'
  /** The page had no sign-in form to begin with. */
  | 'already-signed-in'
  /** A captcha: a person must sign in. */
  | 'captcha'
  /** A code the vault doesn't hold (SMS, email, or no authenticator key saved): the tab is handed to the run. */
  | 'needs-code'
  /** The site said no, or nothing happened. */
  | 'failed'
  /** The page went somewhere the login is not for. */
  | 'wrong-site';

export interface SignInResult {
  status: SignInStatus;
  /** For the run: what happened, never a secret. */
  message: string;
  /** Where the tab ended up (no query or fragment). */
  url?: string;
  title?: string;
  /**
   * The tab stays open at the code step for the run to finish (`needs-code`): it gets the code from the
   * email or SMS itself. The password is already sent and wiped from the page.
   */
  handOver?: boolean;
}

/** What the page shows now (FIND_FORM). */
interface Form {
  user: boolean;
  userValue?: string;
  pass: boolean;
  code: boolean;
  /** One box per digit. */
  codeBoxes: number;
  captcha: boolean;
  /** No fields here, but frames that may hold them. */
  frames: boolean;
  /** No fields here, but a "Log in" / "Sign in" button that opens them (a dialog the vault doesn't open). */
  loginButton?: boolean;
  /** The visible fields as type:name (never values), for a failure message. */
  fields?: string;
  title: string;
  error?: string;
}

/**
 * Finds the sign-in fields and marks them (`data-tara-vault`): visible, enabled inputs. A password field;
 * the account field (autocomplete username/email, a name like user/email/login/phone, or the text field
 * just before the password); a code field (autocomplete one-time-code, or a name like otp/code/2fa, or a
 * row of one-character boxes) when there is no password field.
 */
const FIND_FORM = `(() => {
  for (const el of document.querySelectorAll('[data-tara-vault]')) el.removeAttribute('data-tara-vault');
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05 && !el.disabled && !el.readOnly;
  };
  const inputs = [...document.querySelectorAll('input')].filter(shown);
  const words = (i) => [i.name, i.id, i.autocomplete, i.placeholder, i.getAttribute('aria-label'), i.labels && i.labels[0] && i.labels[0].textContent].filter(Boolean).join(' ');
  const textual = inputs.filter((i) => ['text', 'email', 'tel', 'number', ''].includes(i.type));
  const pass = inputs.find((i) => i.type === 'password');
  let code;
  let boxes = [];
  if (!pass) {
    code = textual.find((i) => i.autocomplete === 'one-time-code') ||
      textual.find((i) => /otp|totp|2fa|mfa|one.?time|verification|verify|security.?code|auth.*code|passcode|\\bcode\\b|\\bpin\\b/i.test(words(i)));
    // Digit boxes are often transparent inputs under drawn boxes (Flipkart): any box with a size counts.
    const sized = (el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && !el.disabled; };
    const digitable = [...document.querySelectorAll('input')].filter((i) => sized(i) && ['text', 'tel', 'number', ''].includes(i.type));
    const single = digitable.filter((i) => i.maxLength === 1);
    // One box per digit: one-character fields, or a row of 4–8 tel fields (Flipkart sets no maxlength).
    const tel = digitable.filter((i) => i.type === 'tel');
    if (!code && single.length >= 4 && single.length <= 8) boxes = single;
    else if (!code && tel.length >= 4 && tel.length <= 8) boxes = tel;
  }
  // With a password box, the account box is in its form, never another form on the page (Flipkart's
  // "Send Query" form has an email box above the sign-in dialog).
  const others = textual.filter((i) => i !== code && !boxes.includes(i) && !(pass && pass.form && i.form && i.form !== pass.form));
  let user = others.find((i) => /username|email/.test(i.autocomplete)) ||
    others.find((i) => /user|e-?mail|login|phone|mobile|account|identifier/i.test(words(i)));
  if (!user && pass) user = others.filter((i) => i.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING).pop();
  if (user && !pass && !code && !boxes.length && !/username|email/.test(user.autocomplete) && !/user|e-?mail|login|phone|mobile|account|identifier/i.test(words(user))) user = undefined;
  // An account box alone is a first sign-in step only if its form asks for nothing else: a contact or
  // newsletter form (Flipkart's landing page: name, email, topic, message) is never filled.
  if (user && !pass && !code && !boxes.length) {
    const form = user.closest('form');
    const fillable = (el) => el !== user && shown(el) && !['hidden', 'submit', 'button', 'checkbox', 'radio', 'image', 'reset'].includes(el.type);
    if (form && [...form.querySelectorAll('input, textarea, select')].some(fillable)) user = undefined;
  }
  if (user) user.setAttribute('data-tara-vault', 'user');
  if (pass) pass.setAttribute('data-tara-vault', 'pass');
  if (code) code.setAttribute('data-tara-vault', 'code');
  boxes.forEach((b, n) => b.setAttribute('data-tara-vault', 'code-' + n));
  // Widget captchas, and image ones (a picture of characters and a box to type them, as Amazon shows
  // with the password page again): without this the page looks unchanged and the sign-in says "Nothing changed".
  const captcha = [...document.querySelectorAll('iframe, .g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]')].some((el) =>
    shown(el) && (el.tagName !== 'IFRAME' || /recaptcha|hcaptcha|turnstile|challenges\\.cloudflare|arkoselabs|funcaptcha|captcha/i.test(el.src))) ||
    inputs.some((i) => /captcha/i.test(words(i))) ||
    [...document.querySelectorAll('img')].some((im) => shown(im) && /captcha/i.test(im.src + ' ' + im.alt));
  const errors = [...document.querySelectorAll('[role=alert], [aria-live=assertive], [aria-live=polite], .error, .alert, [class*=error i], [class*=invalid i]')]
    .filter((el) => el.getBoundingClientRect().height > 0)
    .map((el) => (el.innerText || '').trim()).filter((t) => t && t.length < 300);
  return {
    user: Boolean(user), userValue: user ? user.value : undefined, pass: Boolean(pass), code: Boolean(code) || boxes.length > 0,
    codeBoxes: boxes.length, captcha, frames: !user && !pass && !code && !boxes.length && document.querySelectorAll('iframe').length > 0,
    loginButton: !user && !pass && !code && !boxes.length && [...document.querySelectorAll('button, a, [role=button]')].some((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && /^(log ?in|sign ?in)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim());
    }),
    title: document.title, error: [...new Set(errors)].join(' · ').slice(0, 300) || undefined,
    fields: [...document.querySelectorAll('input, textarea, select')].filter((i) => !['hidden', 'submit', 'button', 'checkbox', 'radio'].includes(i.type) && i.getBoundingClientRect().width > 0)
      .slice(0, 16).map((i) => (i.type || i.tagName.toLowerCase()) + (i.name ? ':' + i.name : '') + (inputs.includes(i) ? '' : '(hidden)')).join(', '),
  };
})()`;

/** Focuses a marked field and selects what is in it, so typing replaces it. */
const focus = (mark: string) => `(() => {
  const el = document.querySelector('[data-tara-vault="${mark}"]');
  if (!el) return false;
  el.scrollIntoView({ block: 'center' });
  el.focus();
  if (el.select) el.select();
  return document.activeElement === el;
})()`;

/**
 * Where to click to submit: a button that reads like "Sign in", "Next", "Continue", "Verify" (a submit one
 * first), else the form's own submit button; undefined = press Enter in the field. The field's form is
 * searched before the page, and buttons after the field before those above it (a header "Login" sits
 * above a dialog's own). Buttons for another way in ("Sign in with a passkey", "… with Google",
 * "Forgot password") are never picked.
 */
const submitTarget = (mark: string) => `(() => {
  const field = document.querySelector('[data-tara-vault="${mark}"]');
  const form = field && field.closest('form');
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.disabled && el.getAttribute('aria-disabled') !== 'true'; };
  const label = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
  const words = /^(log ?in|sign ?in|continue|next|submit|verify|confirm|proceed|login|done)\\b/i;
  const otherWay = /passkey|security key|face id|touch id|with (google|apple|facebook|microsoft|github|linkedin|x|twitter|sso)\\b|single sign|\\bsso\\b|forgot|sign ?up|create|register/i;
  const below = (el) => Boolean(field && field.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  const buttons = (root) => {
    const all = [...root.querySelectorAll('button, input[type=submit], input[type=button], [role=button]')].filter((el) => shown(el) && !otherWay.test(label(el)));
    return [...all.filter(below), ...all.filter((el) => !below(el))];
  };
  const choose = (list, inForm) => list.find((el) => el.type === 'submit' && words.test(label(el))) || list.find((el) => words.test(label(el))) ||
    (inForm ? list.find((el) => el.type === 'submit') : undefined);
  const pick = (form && choose(buttons(form), true)) || choose(buttons(document), false);
  if (!pick) return undefined;
  pick.scrollIntoView({ block: 'center' });
  const r = pick.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`;

/** Where the visible button or link reading exactly `text` is (the one that opens a sign-in dialog). */
const opener = (text: string) => `(() => {
  const want = ${JSON.stringify(text.trim().toLowerCase())};
  const el = [...document.querySelectorAll('button, a, [role=button]')].find((b) => {
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (b.innerText || b.getAttribute('aria-label') || '').trim().toLowerCase() === want;
  });
  if (!el) return undefined;
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`;

/** Empties the fields typed into, in case the page stays on them (a failed sign-in). */
export const CLEAR = `(() => {
  for (const el of document.querySelectorAll('[data-tara-vault]')) {
    if (el.getAttribute('data-tara-vault') !== 'user') el.value = '';
    el.removeAttribute('data-tara-vault');
  }
  // Every password box too (shadow roots, same-origin frames): a redrawn form may hold a copy.
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.tagName === 'INPUT' && el.type === 'password') el.value = '';
      if (el.shadowRoot) walk(el.shadowRoot);
      if (el.tagName === 'IFRAME') try { if (el.contentDocument) walk(el.contentDocument); } catch {}
    }
  };
  walk(document);
  return true;
})()`;

export interface SignInOptions {
  /** The page to open. */
  url: string;
  /** Whether an address is one this login may be typed into. */
  allowed: (url: string) => boolean;
  secrets: Secrets;
  /** The button that opens the sign-in form when the page shows only that (e.g. "Login"). */
  openWith?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for a page to change after submitting. */
  settleMs?: number;
}

const ROUNDS = 5;
const POLL_MS = 500;

const sleeper = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** An address without query or fragment (they may hold tokens). */
export function plainUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '';
  }
}

/** Removes the secrets from text going back to the run (an error that echoes what was typed). */
function redact(text: string | undefined, secrets: Secrets): string | undefined {
  if (!text) return text;
  let out = text;
  for (const s of [secrets.password, ...(secrets.codes ?? [])])
    if (s && s.length >= 3) out = out.split(s).join('•••');
  return out;
}

/** What a failed step's page showed, so a person can see why without opening it. */
const seen = (f: Form) => (f.fields ? ` Page fields: ${f.fields}.` : ' The page shows no fields.');

const signature = (f: Form, url: string) =>
  JSON.stringify([plainUrl(url), f.user, f.pass, f.code, f.codeBoxes, f.captcha]);

export async function signIn(page: VaultPage, o: SignInOptions): Promise<SignInResult> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? sleeper;
  const settleMs = o.settleMs ?? 15_000;
  const secrets: Secrets = { ...o.secrets, codes: [] };
  const done = async (status: SignInStatus, message: string): Promise<SignInResult> => {
    const url = await page.url().catch(() => '');
    const title = await page.evaluate<string>('document.title').catch(() => undefined);
    return { status, message: redact(message, secrets) ?? message, url: plainUrl(url) || undefined, title };
  };
  const read = () => page.evaluate<Form>(FIND_FORM);
  /** The form once the page shows fields (or a captcha), or what it shows after `ms`. */
  const settle = async (ms: number, before?: string): Promise<Form> => {
    const until = now() + ms;
    for (;;) {
      const url = await page.url().catch(() => '');
      const form = await read().catch(() => undefined);
      if (form) {
        const changed = before === undefined || signature(form, url) !== before;
        const ready = form.user || form.pass || form.code || form.captcha;
        if (changed && (ready || before !== undefined)) {
          // A page that just changed may still be drawing its next step: look once more.
          if (before !== undefined && !ready) {
            await sleep(POLL_MS * 2);
            const again = await read().catch(() => undefined);
            if (again) return again;
          }
          return form;
        }
        if (now() >= until) return form;
      } else if (now() >= until)
        return {
          user: false,
          pass: false,
          code: false,
          codeBoxes: 0,
          captcha: false,
          frames: false,
          title: '',
        };
      await sleep(POLL_MS);
    }
  };
  const type = async (mark: string, text: string) => {
    if (!(await page.evaluate<boolean>(focus(mark)))) throw new Error(`could not focus the ${mark} field`);
    await page.insertText(text);
  };

  await page.navigate(o.url);
  if (!o.allowed(await page.url()))
    return done('wrong-site', 'The sign-in page went to an address this login is not saved for.');
  let form = await settle(10_000);
  // A page that shows only a "Login" button: open its dialog once.
  if (o.openWith && !form.user && !form.pass && !form.code && !form.captcha) {
    const at = await page.evaluate<{ x: number; y: number } | undefined>(opener(o.openWith));
    if (at) {
      const before = signature(form, await page.url());
      await page.click(at.x, at.y);
      form = await settle(10_000, before);
    }
  }
  let typedPassword = false;
  let typedCode = false;
  let typedAccount = false;
  for (let round = 0; round < ROUNDS; round++) {
    const url = await page.url();
    if (!o.allowed(url))
      return done(
        'wrong-site',
        `The page moved to ${new URL(url).host}, which this login is not saved for (add it to its sites if it belongs).`,
      );
    if (form.captcha) return done('captcha', 'The site shows a captcha: a person must sign in.');
    if (!form.user && !form.pass && !form.code) {
      if (round === 0 && form.loginButton)
        return done(
          'failed',
          'The page shows a Log in button but no sign-in form: save the address of the sign-in page itself (the vault does not open sign-in dialogs).',
        );
      if (round === 0)
        return form.frames
          ? done(
              'failed',
              'No sign-in fields on the page itself (the form may be inside a frame, which the vault does not fill).',
            )
          : done(
              'already-signed-in',
              'The sign-in page shows no sign-in form: the browser seems to be signed in already.',
            );
      // Finishing can take seconds (Flipkart sends its dashboard a few seconds after the code), and
      // closing the tab early can lose the session: wait until the page stops offering a Log in button.
      const until = now() + settleMs;
      while (form.loginButton && now() < until) {
        await sleep(POLL_MS * 2);
        form = (await read().catch(() => undefined)) ?? form;
      }
      if (form.user || form.pass || form.code || form.captcha) continue;
      if (form.loginButton)
        return done(
          'failed',
          `After the last step the page still shows a Log in button: the sign-in did not take.${seen(form)}`,
        );
      await sleep(POLL_MS * 4);
      return done('signed-in', 'Signed in: the page no longer asks for anything.');
    }
    // Only the account box we already typed: the next step may still be on its way (Flipkart shows it
    // alone for a moment before the OTP boxes). Wait for the page to change before calling it a repeat.
    if (typedAccount && form.user && !form.pass && !form.code && !form.captcha)
      form = await settle(settleMs, signature(form, url));
    // A field asked for again after it was typed: the site said no. Never type it twice.
    if ((form.pass && typedPassword) || (form.code && typedCode))
      return done(
        'failed',
        `The site asked again after the ${form.pass ? 'password' : 'code'} was typed${form.error ? `: "${form.error}"` : ''}. Not retried (a second wrong try can lock the account); a person should check the login.${seen(form)}`,
      );
    let last = '';
    // A code page may still show the account box (Flipkart): it isn't asking for the account then.
    if (form.user && !form.code && !(form.pass && form.userValue && form.userValue === secrets.account)) {
      if (!secrets.account)
        return done('failed', 'The site asks for an account, and the saved login has none.');
      if (typedAccount && !form.pass)
        return done(
          'failed',
          `The site asked for the account again${form.error ? `: "${form.error}"` : ''}.${seen(form)}`,
        );
      if (form.userValue !== secrets.account) await type('user', secrets.account);
      typedAccount = true;
      last = 'user';
    }
    if (form.pass) {
      await type('pass', secrets.password);
      typedPassword = true;
      last = 'pass';
    } else if (form.code) {
      let code: string | undefined;
      if (secrets.totp) {
        // A code about to change may expire on the way: wait for the next one.
        if (secondsLeft(secrets.totp, now()) < 4) await sleep(secondsLeft(secrets.totp, now()) * 1000 + 500);
        code = totpCode(secrets.totp, now());
      } else {
        // An emailed or texted code: the run finishes in this tab (it can read the mail; the vault can't).
        // Only after the vault sent the password, so the run never sees a page that still wants it.
        const r = await done(
          'needs-code',
          typedPassword
            ? 'The site asks for a one-time code sent by email or SMS, which the vault does not hold. The password is sent and wiped from the page.'
            : 'The site asks for a one-time code before the password, which the vault does not hold.',
        );
        return typedPassword ? { ...r, handOver: true } : r;
      }
      secrets.codes?.push(code);
      // Digit boxes: focus the first and press the keys, so the boxes move focus themselves. Inserting
      // text box by box isn't a key press: Flipkart's boxes then stay on the first one.
      if (form.codeBoxes) {
        if (!(await page.evaluate<boolean>(focus('code-0'))))
          throw new Error('could not focus the code boxes');
        await page.typeKeys(code.slice(0, form.codeBoxes), 150);
      } else await type('code', code);
      typedCode = true;
      last = form.codeBoxes ? `code-${form.codeBoxes - 1}` : 'code';
    }
    const before = signature(form, url);
    // Some code boxes submit by themselves on the last digit: never click into the page that follows.
    await sleep(POLL_MS * 2);
    const after = await read().catch(() => undefined);
    if (after && signature(after, await page.url().catch(() => '')) === before) {
      const at = await page.evaluate<{ x: number; y: number } | undefined>(submitTarget(last));
      if (at) await page.click(at.x, at.y);
      else {
        await page.evaluate<boolean>(focus(last));
        await page.pressEnter();
      }
    }
    form = await settle(settleMs, before);
    if (signature(form, await page.url().catch(() => '')) === before)
      return done(
        'failed',
        `Nothing changed after submitting${form.error ? `: "${form.error}"` : ''}.${seen(form)}`,
      );
  }
  return done('failed', 'The site kept asking for more steps than a sign-in takes.');
}

/** Empties typed fields and closes the tab; never throws. */
export async function cleanUp(page: VaultPage): Promise<void> {
  await page.evaluate(CLEAR).catch(() => undefined);
  await page.close().catch(() => undefined);
}
