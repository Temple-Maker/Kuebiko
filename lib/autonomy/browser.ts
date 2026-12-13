import { randomBytes } from "node:crypto";
import type { JSHandle, Page } from "playwright-core";
import { notte } from "../notte";

export type WebControl = {
  ref: string;
  label: string;
  type: string;
  options?: string[];
  filled: boolean;
  checked: boolean;
  href?: string;
  required?: boolean;
  actionOrigin?: string;
  formId?: string;
  /** Included on the first control per form, shared by every matching formId. */
  formText?: string;
};
export type WebPage = {
  url: string;
  title: string;
  text: string;
  controls: WebControl[];
  /** Host-only post-submit evidence, excluded from serialized observations. */
  validation?: {
    fields: ("name" | "email" | "phone" | "comments" | "sms")[];
    reason: "invalid" | "required" | "rejected" | "verification";
  };
};
export type WebAction = {
  op: "fill" | "select" | "click";
  ref: string;
  value?: string;
};

function secure(url: string) {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" && !u.username && !u.password) return u;
  } catch {}
}

type ReplyFrame = { name: string; url: string; observe?: boolean };
type Validation = NonNullable<WebPage["validation"]>;
type Permit = { id: string; url: string; requestId?: string; replied?: boolean };
const withoutFragment = (url: string) => url.split("#", 1)[0];

// Run in a separate JS world. Only the Gravity Forms number and whether this
// is the response frame enter the function. No site text crosses back to CDP.
const validationScript = String.raw`function(number, hidden) {
  const form = document.getElementById("gform_" + number);
  if (!form || form.getAttribute("target") !== "gform_ajax_frame_" + number) return null;
  const scope = document.getElementById("gform_wrapper_" + number) || form;
  if (scope.contains && !scope.contains(form)) return null;
  const text = node => (node?.textContent || "").slice(0, 512).replace(/\s+/g, " ").trim();
  const active = node => node && !node.closest?.('[hidden],[aria-hidden="true"],template') &&
    (hidden || !node.checkVisibility || node.checkVisibility({ checkVisibilityCSS: true }));
  const verification = /\b(?:re-?captcha|captcha|human verification|verify (?:that )?you(?: are|'re) (?:human|not a robot))\b/i;
  const summary = scope.querySelector(".gform_validation_errors, .validation_error");
  const rejected = active(summary) && !!text(summary);
  let verify = rejected && verification.test(text(summary));
  const fields = new Set();
  let required = true, flagged = false;
  const controls = form.querySelectorAll("input,textarea");
  if (controls.length > 200) return null;
  for (const el of controls) {
    if (el.disabled || !active(el) || (el.form && el.form !== form) ||
        !["text", "tel", "email", "textarea", "checkbox"].includes(el.type)) continue;
    const group = el.closest(".gfield");
    const error = group?.querySelector(".gfield_validation_message, .validation_message");
    const invalid = el.getAttribute("aria-invalid") === "true";
    const errorId = invalid && el.getAttribute("aria-errormessage");
    const linked = errorId && document.getElementById(errorId);
    const detail = active(error) ? text(error) :
      active(linked) && group?.contains?.(linked) ? text(linked) : "";
    // Reading validity is passive. Calling checkValidity() would fire events.
    const native = !hidden && el.willValidate && el.matches(":user-invalid") && !el.validity.valid;
    if (!native && !invalid && !detail && !group?.classList.contains("gfield_error")) continue;
    flagged = true;
    if (verification.test(detail)) verify = true;
    const label = text(el.labels?.[0]).replace(/\s*(?:\(required\)|\*)$/i, "");
    const field =
      el.type === "text" && /^(?:full |your |name )?name$/i.test(label) ? "name" :
      el.type === "email" && /^(?:your )?e-?mail(?: address)?$/i.test(label) ? "email" :
      el.type === "tel" && /^(?:your )?(?:phone|telephone|mobile)(?: number)?$/i.test(label) ? "phone" :
      el.type === "textarea" && /^(?:additional )?comments?$/i.test(label) ? "comments" :
      el.type === "checkbox" && /\b(?:sms|text messages?)\b/i.test(label + " " + text(group?.querySelector("legend"))) ? "sms" : "";
    if (field) {
      fields.add(field);
      if (!(native && el.validity.valueMissing) && !/\bis required\b|^required[.!]?$/i.test(detail))
        required = false;
    }
  }
  if (verify) return { fields: [], reason: "verification" };
  if (fields.size) return { fields: [...fields], reason: required ? "required" : "invalid" };
  return rejected || flagged ? { fields: [], reason: "rejected" } : null;
}`;

function decodeValidation(value: unknown): Validation | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return;
  const { reason, fields } = value as Validation;
  if (!Array.isArray(fields) || fields.length > 5 ||
      !fields.every(f => ["name", "email", "phone", "comments", "sms"].includes(f))) return;
  if (reason === "verification" || reason === "rejected") {
    if (!fields.length) return { reason, fields: [] };
  } else if ((reason === "invalid" || reason === "required") && fields.length) {
    return { reason, fields: [...new Set(fields)] };
  }
}

// An unavailable diagnostic must neither block the browser nor cause a retry.
async function bounded<T>(probe: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1200); }),
    ]);
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}

// Playwright route() only intercepts the first request of a redirect chain.
// Fetch pauses every hop. Add a second, browser-enforced policy to the actual
// document before any of its scripts run, including on subsequent navigations.
async function pin(page: Page, origin: string) {
  const context = page.context();
  const cdp = await context.newCDPSession(page);
  const main = (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
  let blocked = false;
  let permit: Permit | undefined;
  let observation: {
    post: Permit; frame: ReplyFrame; loaderId: string; number: string; pageUrl: string;
    before: Validation | null | undefined; remaining: number;
  } | undefined;
  const within = (url: string) => secure(url)?.origin === origin;
  const policy = [
    "sandbox allow-forms allow-scripts allow-same-origin",
    "form-action 'self'",
    "base-uri 'self'",
    "connect-src 'self'",
    "frame-src 'self'",
    "worker-src 'none'",
    "object-src 'none'",
  ].join("; ");
  const googleAssets = new Set([
    "https://www.gstatic.com",
    "https://ssl.gstatic.com",
    "https://fonts.gstatic.com",
    "https://fonts.googleapis.com",
  ]);

  context.on("page", (other) => {
    if (other !== page) {
      blocked = true;
      void other.close().catch(() => {});
    }
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame() && !within(frame.url())) blocked = true;
  });
  await cdp.send("Network.setBypassServiceWorker", { bypass: true });
  cdp.on("Fetch.requestPaused", async (event) => {
    const { requestId, request, resourceType, frameId, responseStatusCode } = event;
    const document = resourceType === "Document";
    const target = secure(request.url);
    const asset =
      origin === "https://docs.google.com" &&
      googleAssets.has(target?.origin ?? "") &&
      request.method === "GET" &&
      ["Script", "Stylesheet", "Font", "Image"].includes(resourceType);
    try {
      // Gravity Forms posts into a hidden same-origin response frame. No
      // other subframe can navigate, run scripts or fetch any resources.
      const reply =
        document &&
        permit &&
        frameId === permit.id &&
        target?.href === permit.url &&
        request.method === "POST" &&
        (responseStatusCode === undefined ? !permit.requestId : permit.requestId === requestId);
      if (blocked || (frameId !== main && !reply) || !(target?.origin === origin || asset)) {
        if (document && frameId === main) blocked = true;
        await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
      } else if (responseStatusCode !== undefined) {
        const approved = reply ? permit : undefined;
        await cdp.send("Fetch.continueResponse", {
          requestId,
          responseCode: responseStatusCode,
          responseHeaders: [
            ...(event.responseHeaders ?? []),
            {
              name: "Content-Security-Policy",
              value: reply
                ? "sandbox allow-same-origin; default-src 'none'; form-action 'none'"
                : policy,
            },
          ],
        });
        if (approved && (responseStatusCode === 200 || responseStatusCode === 400 || responseStatusCode === 422))
          approved.replied = true;
      } else {
        if (reply && permit) permit.requestId = requestId;
        await cdp.send("Fetch.continueRequest", { requestId, interceptResponse: document });
      }
    } catch {
      // A cancelled asset is harmless. An unguarded navigation is not.
      if (document) blocked = true;
      await cdp.send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => {});
    }
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  function check() {
    if (blocked || !within(page.url())) throw Error("Outside the approved site.");
  }
  async function inspect(frameId: string, number: string) {
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
      frameId, worldName: "callback-validation",
    });
    const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
      executionContextId,
      functionDeclaration: validationScript,
      arguments: [{ value: number }, { value: frameId !== main }],
      returnByValue: true,
      silent: true,
    });
    return exceptionDetails ? undefined : decodeValidation(result.value);
  }
  async function arm(frame: ReplyFrame) {
    if (!/^gform_ajax_frame_\d+$/.test(frame.name) || !within(frame.url))
      throw Error("Invalid response frame.");
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const frames = frameTree.childFrames?.filter((f) => f.frame.name === frame.name);
    if (frames?.length !== 1) throw Error("Missing response frame.");
    const target = frames[0].frame;
    if (target.url !== "about:blank" && !within(target.url)) throw Error("Unsafe response frame.");
    const post: Permit = { id: target.id, url: frame.url };
    const number = frame.name.slice("gform_ajax_frame_".length);
    if (frame.observe && number.length <= 10) {
      observation = {
        post, frame, number, loaderId: target.loaderId, pageUrl: withoutFragment(page.url()),
        before: await bounded(() => inspect(main, number)), remaining: 12,
      };
    }
    permit = post;
  }
  async function validation() {
    const state = observation;
    if (!state || state.remaining-- <= 0 || state.pageUrl !== withoutFragment(page.url())) return;
    return bounded(async () => {
      const { post, frame, number, before } = state;
      // The POST permission has already been revoked. Only its exact new
      // document may supply server-side errors, never a sibling or old frame.
      if (post.replied) {
        const { frameTree } = await cdp.send("Page.getFrameTree");
        const child = frameTree.childFrames?.filter(f => f.frame.name === frame.name);
        if (frameTree.frame.id === main && child?.length === 1) {
          const target = child[0].frame;
          if (target.id === post.id && withoutFragment(target.url) === post.url &&
              (!state.loaderId || target.loaderId !== state.loaderId)) {
            const reply = await inspect(post.id, number);
            if (reply) return reply;
          }
        }
      }
      if (before === undefined) return;
      const after = await inspect(main, number);
      if (!after || !before) return after ?? undefined;
      if (!after.fields.length) return after.reason === before.reason ? undefined : after;
      const fields = after.fields.filter(f => !before.fields.includes(f));
      return fields.length ? { reason: after.reason, fields } : undefined;
    });
  }
  return {
    check,
    arm,
    validation,
    reset: () => { observation = undefined; },
    clear: () => {
      permit = undefined;
    },
  };
}

type Survey = {
  view: Omit<WebPage, "controls"> & { controls: Omit<WebControl, "ref">[] };
  target(index: number): HTMLElement;
  frame(index: number): ReplyFrame | undefined;
  option(index: number, label: string): HTMLElement | null;
};

// Fixed code only. The page keeps the actual elements, form destinations,
// values and full URLs in a closure. Only the public view is serialized.
// No selector, label, value or other part of an action is spliced into code.
const scan = String.raw`(() => {
  const here = location.href;
  const clean = s => (s || "").replace(/\s+/g, " ").trim();
  const attr = (el, name) => el?.getAttribute(name) || "";
  const visible = el => el?.isConnected &&
    !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
    Array.from(el.getClientRects()).some(r => r.width > 0 && r.height > 0 &&
      r.right + scrollX > 0 && r.bottom + scrollY > 0) &&
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const enabled = el => !el.matches(":disabled") && !el.readOnly &&
    !el.closest('[aria-disabled="true"],[aria-readonly="true"]');
  function text(root, limit) {
    if (!root) return "";
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let out = "", previous;
    for (let n; out.length < limit && (n = walk.nextNode());) {
      const parent = n.parentElement;
      if (!clean(n.data) || !visible(parent) ||
          parent.closest('input,textarea,select,script,style,[contenteditable],[role="textbox"],[role="listbox"],[role="combobox"],.gfield_validation_message,.gform_validation_errors,.gfield .validation_message,.gform_wrapper .validation_error')) continue;
      const block = parent.closest('div,p,li,h1,h2,h3,h4,h5,h6,td,tr,legend,[role="heading"]');
      out += (previous === block ? " " : "\n") + clean(n.data);
      previous = block;
    }
    return out.trim().slice(0, limit);
  }
  function destination(raw) {
    try {
      const u = new URL(raw, document.baseURI);
      if (u.protocol === "https:" && u.origin === location.origin && !u.username && !u.password) return u;
    } catch {}
  }
  const localTarget = target => !target || target.toLowerCase() === "_self";
  const sensitive = /password|passwd|passcode|passphrase|user[ _-]?name|sign[ _-]?in|log[ _-]?in|one[ _-]?time|verification[ _-]?code|security[ _-]?code|authenticator|captcha|webauthn|\b(?:pin|otp|2fa|mfa|cvv2?|cvc2?|csc|ssn)\b|credit[ _-]?card|debit[ _-]?card|card[ _-]?(?:number|num|holder|exp|code|name|verification)|\bcc[-_ ]?(?:number|num|name|exp|csc|type)|bank[ _-]?account|routing[ _-]?number|api[ _-]?key|private[ _-]?key|file[ _-]?upload|upload[ _-]?file/i;
  const kind = el => attr(el, "role").toLowerCase();
  const choiceLabel = el => clean(attr(el, "aria-label") || el.label || el.textContent);
  function choices(el) {
    const menu = document.getElementById(attr(el, "aria-controls")) || el;
    return Array.from(menu.querySelectorAll('[role="option"]'));
  }
  function describe(el) {
    if (!visible(el) || !enabled(el)) return;
    const tag = el.localName;
    const role = kind(el);
    const native = tag === "input" || tag === "select" || tag === "textarea";
    let type = tag === "input" ? el.type : tag === "button" ? el.type :
      tag === "a" ? "link" : native ? tag : role;
    if (!native && type === "combobox") type = "listbox";
    if (!/^(?:text|search|email|url|tel|number|date|time|textarea|select|listbox|checkbox|radio|submit|button|link)$/.test(type)) return;
    if (type === "link" && tag !== "a") return;
    const base = attr(document.querySelector("base[target]"), "target");
    const link = el.closest("a[href]");
    const href = link && destination(attr(link, "href"));
    if (link && (!href || href.search || href.hash || link.hasAttribute("download") || link.hasAttribute("ping") ||
        !localTarget(attr(link, "target") || base) || link !== el)) return;
    const form = el.form || el.closest('form,[role="form"]');
    const action = attr(el, "formaction") || attr(form, "action") || here;
    const target = attr(el, "formtarget") || attr(form, "target") || base;
    let frame;
    if (form || el.hasAttribute("formaction")) {
      const endpoint = destination(action);
      if (!endpoint) return;
      if (!localTarget(target)) {
        if (!form || !/^gform_ajax_frame_\d+$/.test(target) ||
            (attr(el, "formmethod") || attr(form, "method")).toLowerCase() !== "post") return;
        const frames = Array.from(document.querySelectorAll("iframe")).filter(f => attr(f, "name") === target);
        if (frames.length !== 1 ||
            Array.from(frames[0].getClientRects()).some(r => r.width !== 0 || r.height !== 0) ||
            frames[0].hasAttribute("srcdoc")) return;
        const src = attr(frames[0], "src");
        if (src && src !== "about:blank" && !destination(src)) return;
        endpoint.hash = "";
        const number = target.slice("gform_ajax_frame_".length);
        frame = { name: target, url: endpoint.href,
          observe: type === "submit" && attr(form, "id") === "gform_" + number };
      }
    }
    // A hidden form helper can have autocomplete=new-password. Never
    // target it, but only lock the whole form for a real credential prompt.
    const privateInputs = 'input[type="password"],[autocomplete*="password" i],[autocomplete*="cc-" i],[autocomplete*="one-time-code" i]';
    if (form && Array.from(form.querySelectorAll(privateInputs)).some(visible)) return;

    const group = el.closest('[role="listitem"],fieldset');
    // Gravity Forms can mark a checkbox group required only in the fieldset
    // legend, even when a list item wraps each individual unchecked box.
    const legend = type === "checkbox" && el.closest("fieldset")?.querySelector(":scope > legend");
    const legendText = clean(text(legend, 1024));
    const requiredGroup = /(?:\(\s*required\s*\)|\[\s*required\s*\]|\*)\s*$/i.test(legendText);
    const heading = group?.querySelector('[role="heading"],legend,h1,h2,h3,h4,h5,h6');
    const question = legendText ? legendText.slice(0, 140) : text(heading, 140);
    const labelled = attr(el, "aria-labelledby").split(/\s+/)
      .map(id => text(document.getElementById(id), 140)).filter(Boolean).join(" ");
    const caption = clean(attr(el, "aria-label") || labelled || text(el.labels?.[0], 160) ||
      text(el, 160) || (tag === "input" && (type === "submit" || type === "button") && attr(el, "value")) ||
      attr(el, "placeholder") || attr(el, "title") || attr(el, "name") ||
      (type === "submit" ? "Submit" : ""));
    const label = question && !caption.includes(question) ?
      [question, caption].filter(Boolean).join(" — ") : caption;
    const hints = ["id","name","autocomplete","placeholder","aria-label","title"]
      .map(key => attr(el, key)).join(" ");
    const purpose = (label + " " + hints).normalize("NFKC").replace(/[\u200b-\u200f\ufeff]/g, "");
    if (!label || sensitive.test(purpose.replace(/[_-]/g, " ")) ||
        /\b(?:card|expiry|expiration|cvv|cvc|credentials?|pin|otp|ssn|payment|upload)\b/i.test(purpose.replace(/[_-]/g, " "))) return;
    const selected = el.checked || attr(el, "aria-checked") === "true" || attr(el, "aria-selected") === "true";
    const control = {
      label: label.slice(0, 260), type,
      required: requiredGroup || !!el.required || attr(el, "aria-required") === "true" ||
        !!el.closest('[aria-required="true"]') || /\*\s*$/.test(question),
      checked: !!selected,
      filled: native && !["radio","checkbox","button","submit"].includes(type) ? !!el.value : !!selected,
    };
    if (href) control.href = href.origin + href.pathname;
    if (form || el.hasAttribute("formaction")) control.actionOrigin = location.origin;
    if (control.required && !selected && (type === "radio" || type === "checkbox")) {
      // A required radio group needs one answer, not every alternative.
      if (native && type === "radio" && el.name) {
        const peers = Array.from(document.querySelectorAll('input[type="radio"]'));
        if (peers.some(p => p.name === el.name && p.form === el.form && p.checked && visible(p)))
          control.required = false;
      } else if (!native && !requiredGroup) {
        const peers = el.closest('[role="radiogroup"],[role="group"]') || group;
        if (peers?.querySelector('[aria-checked="true"]')) control.required = false;
      }
    }
    if (type === "select" || type === "listbox") {
      const options = native ? Array.from(el.options).filter(o => !o.hidden && enabled(o)) : choices(el).filter(enabled);
      const names = options.map(choiceLabel).filter(label => label && label.length <= 160);
      control.options = (native ? names : [...new Set(names)]).slice(0, 100);
      if (!native) control.filled = options.some(o => attr(o, "aria-selected") === "true" &&
        (!o.hasAttribute("data-value") || attr(o, "data-value") !== ""));
    }
    return { control, form, frame, identity: JSON.stringify([control, hints, attr(form, "id"), action, target, href?.href,
      el.value, attr(el, "data-value"), tag === "select" ? Array.from(el.options, o => o.value) : null]) };
  }
  const selector = 'input,textarea,button,select,a[href],[role="button"],[role="radio"],[role="checkbox"],[role="combobox"],[role="listbox"],[role="option"]';
  function inventory() {
    const rows = [];
    const forms = new Map();
    // Keep the form together even when a large site menu precedes it.
    const rank = el => el.form || el.closest('form,[role="form"]') ? 0 :
      el.localName === "a" || el.closest('nav,header,footer,[role="navigation"]') ? 2 : 1;
    const candidates = Array.from(document.querySelectorAll(selector));
    candidates.sort((a, b) => rank(a) - rank(b));
    for (const el of candidates) {
      const item = describe(el);
      if (!item) continue;
      const form = item.form;
      if (form) {
        if (!forms.has(form)) {
          forms.set(form, "form" + forms.size);
          const context = text(form, 10001);
          if (context && context.length <= 10000) item.control.formText = context;
        }
        item.control.formId = forms.get(form);
      }
      rows.push({ el, ...item });
      if (rows.length >= 100) break;
    }
    return rows;
  }
  const title = clean(document.title).slice(0, 180), body = text(document.body, 10000);
  const disabled = Array.from(document.querySelectorAll(selector)).filter(el => visible(el) && !enabled(el));
  const gate = /(?:sign|log)[ -]?in (?:is )?required|(?:sign|log)[ -]?in (?:to google )?to (?:continue|access|fill|complete|respond)|must (?:be )?(?:sign|log)(?:ged|ed)?[ -]?in/i.test(clean(body)) ||
    (location.hostname === "docs.google.com" && disabled.length > 1 &&
      /sign in/i.test(body) && disabled.some(el => /^(submit|next)$/i.test(clean(el.textContent))));
  const rows = gate ? [] : inventory();
  const notice = gate ? "Sign-in required. " : disabled.length ? "This page has disabled controls. " : "";
  return {
    view: {
      url: location.origin + location.pathname,
      title, text: notice + body,
      controls: rows.map(r => r.control),
    },
    frame(index) { return rows[index].frame; },
    target(index) {
      const fresh = inventory();
      if (location.href !== here || !rows[index] || clean(document.title).slice(0, 180) !== title ||
          text(document.body, 10000) !== body || fresh.length !== rows.length ||
          rows.some((r,i) => r.el !== fresh[i].el || r.form !== fresh[i].form ||
            r.control.formText !== fresh[i].control.formText || r.identity !== fresh[i].identity))
        throw Error("Page changed");
      return rows[index].el;
    },
    option(index, label) {
      const el = rows[index].el;
      if (location.href !== here || !visible(el) || !enabled(el)) throw Error("Page changed");
      const matches = choices(el).filter(o => visible(o) && enabled(o) && choiceLabel(o) === label &&
        !o.closest('a[href],input,textarea,select,button:not([type="button"]),[formaction],[formtarget]'));
      return matches.length === 1 ? matches[0] : null;
    },
  };
})()`;

type Snapshot = {
  survey: JSHandle<Survey>;
  controls: WebControl[];
};

async function perform(
  page: Page,
  snapshot: Snapshot,
  action: WebAction,
  arm: (frame: ReplyFrame) => Promise<void>,
) {
  const { survey, controls } = snapshot;
  const index = controls.findIndex((item) => item.ref === action.ref);
  const control = controls[index];
  if (!control) throw Error("Stale control.");
  const { type, options } = control;
  const { op, value } = action;
  const field = /^(text|search|email|url|tel|number|date|time|textarea)$/.test(type);
  const button = /^(checkbox|radio|submit|button|link)$/.test(type);
  if (
    !(
      (op === "click" &&
        value === undefined &&
        (button || (type === "listbox" && !options?.length))) ||
      (op === "fill" && field && typeof value === "string" && value.length <= 4000) ||
      (op === "select" &&
        (type === "select" || type === "listbox") &&
        value &&
        options?.filter((label) => label === value).length === 1)
    )
  )
    throw Error("Invalid operation.");

  // Use an ElementHandle for this particular node. A retried locator could
  // otherwise match a replacement button that the planner never saw.
  const frame =
    op === "click" && (type === "button" || type === "submit")
      ? await survey.evaluate((s, i) => s.frame(i), index)
      : undefined;
  if (frame) await arm(frame);
  const el = await survey.evaluateHandle((s, i) => s.target(i), index);
  try {
    if (op === "fill") await el.fill(value!);
    else if (op === "click") {
      const response =
        frame &&
        page
          .waitForEvent("framenavigated", {
            predicate: (f) => f.name() === frame.name && withoutFragment(f.url()) === frame.url,
            timeout: 5000,
          })
          .catch(() => undefined);
      await el.click();
      const loaded = await response;
      if (loaded) await loaded.waitForLoadState("load");
    } else if (await el.evaluate((e) => e.localName === "select")) {
      const chosen = await el.selectOption({ label: value! });
      if (chosen.length !== 1) throw Error("Could not select option.");
    } else {
      // Google Forms uses a listbox. Scope the choice to its own menu.
      if ((await el.getAttribute("aria-expanded")) !== "true") await el.click();
      const option = await page.waitForFunction(
        ({ s, i, label }) => s.option(i, label),
        { s: survey, i: index, label: value! },
        { timeout: 3000 },
      );
      try {
        const item = option.asElement();
        if (!item) throw Error("Missing option.");
        await item.click();
      } finally {
        await option.dispose().catch(() => {});
      }
    }
  } finally {
    await el.dispose().catch(() => {});
  }
}

export async function openWeb(url: string) {
  const start = secure(url);
  if (!start) throw Error("This task requires a secure HTTPS page.");
  const session = notte().Session({
    solve_captchas: false,
    record_session: false,
    log_session: false,
    web_bot_auth: false,
    idle_timeout_minutes: 3,
    max_duration_minutes: 10,
    viewport_width: 1280,
    viewport_height: 900,
  });
  let closed = false;
  let busy = false;
  let current: Snapshot | undefined;
  async function close() {
    if (closed) return;
    closed = true;
    current = undefined;
    await session.stop().catch(() => {});
  }
  try {
    await session.start();
    const sessionId = session.getId();
    const viewerUrl = session.getResponse()?.viewer_url;
    if (!sessionId || !viewerUrl) throw Error("Missing session.");
    const page = await session.page();
    page.setDefaultTimeout(5000);
    await page.context().clearCookies();
    const { check, arm, clear, reset, validation } = await pin(page, start.origin);
    const result = await page.goto(start.href, {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
    if (!result?.ok()) throw Error("Page unavailable.");
    // Some public forms enable their fields only after deferred scripts run.
    await page.waitForLoadState("load", { timeout: 3500 }).catch(() => {});
    const ready = await page
      .waitForFunction(
        () => {
          const fields = document.querySelectorAll(
            'form input:not([type="hidden"]),form textarea,form select,form [role="radio"]',
          );
          return (
            !fields.length ||
            Array.from(fields).some(
              (el) =>
                el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
                !el.closest('[aria-disabled="true"],[inert],[aria-hidden="true"]') &&
                !el.matches(":disabled"),
            )
          );
        },
        undefined,
        { timeout: 2500 },
      )
      .catch(() => undefined);
    await ready?.dispose();
    check();
    return {
      sessionId,
      viewerUrl,
      close,
      async look(): Promise<WebPage> {
        if (closed || busy) throw Error("Browser unavailable.");
        busy = true;
        const previous = current;
        current = undefined;
        try {
          await previous?.survey.dispose().catch(() => {});
          await page.waitForLoadState("domcontentloaded");
          check();
          const survey = await page.evaluateHandle<Survey>(scan);
          const [view, evidence] = await Promise.all([survey.evaluate((s) => s.view), validation()]);
          check();
          if (secure(view.url)?.origin !== start.origin) throw Error("Wrong site.");
          const prefix = randomBytes(6).toString("hex");
          const controls = view.controls.map((c, i) => ({ ...c, ref: "w" + prefix + "_" + i }));
          current = { survey, controls };
          const snapshot = structuredClone({ url: view.url, title: view.title, text: view.text, controls });
          if (evidence) Object.defineProperty(snapshot, "validation", { value: evidence });
          return snapshot;
        } catch {
          await close();
          throw Error("I couldn’t safely read the approved page.");
        } finally {
          busy = false;
        }
      },
      async act(action: WebAction): Promise<void> {
        if (closed || busy || !current) throw Error("Read the page again before acting.");
        busy = true;
        const snapshot = current;
        current = undefined;
        reset();
        try {
          check();
          await perform(page, snapshot, action, arm);
          await page.waitForLoadState("domcontentloaded");
          check();
        } catch {
          // Playwright errors can include the full action, URL and input.
          try {
            check();
          } catch {
            await close();
          }
          throw Error("I couldn’t verify that action on the approved page.");
        } finally {
          clear();
          await snapshot.survey.dispose().catch(() => {});
          busy = false;
        }
      },
    };
  } catch {
    await close();
    throw Error("I couldn’t open the approved site in an isolated browser.");
  }
}
