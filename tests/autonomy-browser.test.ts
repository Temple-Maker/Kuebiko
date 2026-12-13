import { runInNewContext } from "node:vm";
import { beforeEach, expect, it, vi } from "vitest";
import { openWeb } from "@/lib/autonomy/browser";
import { guardWebAction } from "@/lib/autonomy/guard";

const Session = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notte", () => ({ notte: () => ({ Session }) }));
const url = "https://docs.google.com/forms/d/e/sample/viewform";
const foreign = "https://other.test/";
const secret = "private-fixture-value";

beforeEach(() => {
  Session.mockReset();
  const fetch = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", fetch);
  return () => {
    vi.unstubAllGlobals();
    expect(fetch).not.toHaveBeenCalled();
  };
});

// Minimal synthetic elements for the driver's fixed scan. No page source,
// network, credentials, browser process or Notte client is used here.
class Item {
  isConnected = true;
  value = "";
  checked = false;
  hidden = false;
  rect = { width: 100, height: 30, right: 100, bottom: 30 };
  disabled = false;
  required = false;
  form?: Item;
  group?: Item;
  fieldset?: Item;
  legend?: Item;
  options: Item[] = [];
  labels: Item[] = [];
  constructor(
    public localName: string,
    public attrs: Record<string, string> = {},
    public textContent = "",
  ) {}
  get type() {
    return this.attrs.type || "text";
  }
  get name() {
    return this.attrs.name;
  }
  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }
  hasAttribute(key: string) {
    return key in this.attrs;
  }
  getClientRects() {
    return this.hidden ? [] : [this.rect];
  }
  checkVisibility() {
    return !this.hidden;
  }
  matches() {
    return this.disabled;
  }
  closest(selector: string): Item | null {
    if (selector === "fieldset") return this.fieldset ?? null;
    if (selector === "a[href]" && this.localName === "a") return this;
    if (selector.startsWith("form,")) return this.form ?? null;
    if (selector.includes("aria-disabled") && this.attrs["aria-disabled"] === "true") return this;
    if (selector.includes("listitem") || selector.includes("radiogroup")) return this.group ?? null;
    if (selector.includes("h1,")) return this;
    if (selector.startsWith("input,") && ["input", "select", "textarea"].includes(this.localName))
      return this;
    return null;
  }
  querySelector(selector: string) {
    if (selector === ":scope > legend") return this.legend ?? null;
    if (selector.includes("heading")) return this;
    if (selector.includes("aria-checked"))
      return this.options.find((el) => el.attrs["aria-checked"] === "true");
    return null;
  }
  querySelectorAll() {
    return this.options;
  }
  click = vi.fn(async () => {});
  fill = vi.fn(async (value: string) => {
    this.value = value;
  });
  selectOption = vi.fn(async (_: { label: string }) => ["opaque"]);
  evaluate(fn: (el: Item) => unknown) {
    return fn(this);
  }
  async dispose() {}
  asElement() {
    return this;
  }
}

type Paused = (event: object) => Promise<void>;
function fixture(...nodes: Item[]) {
  const body = new Item("body");
  const location = new URL(url);
  const document = {
    body,
    baseURI: url,
    title: "Request a call",
    querySelector: () => null,
    getElementById: () => null,
    querySelectorAll: (selector: string) =>
      selector.startsWith("input[") ? nodes.filter((n) => n.type === "radio") : nodes,
    createTreeWalker(root: Item) {
      const children = root === body ? nodes : [root];
      const list = children.map((el) => ({ data: el.textContent, parentElement: el }));
      return { nextNode: () => list.shift() };
    },
  };
  let pause: Paused;
  const childFrames: { frame: { id: string; name: string; url: string } }[] = [];
  const worlds = new Map<number, object>();
  const send = vi.fn(async (method: string, args?: {
    frameId?: string;
    executionContextId?: number;
    functionDeclaration?: string;
    arguments?: { value: unknown }[];
  }) => {
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "main" }, childFrames } };
    if (method === "Page.createIsolatedWorld") {
      if (args?.frameId === "main") return { executionContextId: 100 };
      if (args?.frameId === "reply") return { executionContextId: 200 };
      throw Error("Unexpected frame");
    }
    if (method === "Runtime.callFunctionOn") {
      const sandbox = {
        document: worlds.get(args!.executionContextId!) ?? { getElementById: () => null },
        args: args!.arguments!.map((a) => a.value),
      };
      const value = runInNewContext("(" + args!.functionDeclaration + ")(...args)", sandbox);
      return { result: { value } };
    }
    return {};
  });
  const cdp = {
    send,
    on: (_: string, callback: Paused) => {
      pause = callback;
    },
  };
  const request = (target: string, type = "Document", method = "GET", extra = {}) =>
    pause({
      requestId: "r",
      request: { url: target, method },
      resourceType: type,
      frameId: "main",
      ...extra,
    });
  const context = {
    on: vi.fn(),
    newCDPSession: async () => cdp,
    clearCookies: vi.fn(async () => {}),
  };
  const page = {
    context: () => context,
    url: () => location.href,
    on: vi.fn(),
    setDefaultTimeout: vi.fn(),
    waitForLoadState: vi.fn(async () => {}),
    waitForEvent: vi.fn(async () => undefined),
    goto: vi.fn(async () => ({ ok: () => true })),
    evaluateHandle: vi.fn(async (script: string) => {
      // The only code evaluated is the constant string from browser.ts.
      const state = runInNewContext(script, {
        document,
        location,
        URL,
        scrollX: 0,
        scrollY: 0,
        NodeFilter: { SHOW_TEXT: 4 },
      });
      return {
        state,
        evaluate: (f: (s: unknown, i?: number) => unknown, i?: number) => f(state, i),
        evaluateHandle: (f: (s: unknown, i: number) => Item, i: number) => f(state, i),
        dispose: async () => {},
      };
    }),
    waitForFunction: async (f: (args: object) => Item, a?: { s: { state: object } }) =>
      a ? f({ ...a, s: a.s.state }) : undefined,
  };
  const stop = vi.fn(async () => {});
  Session.mockReturnValue({
    start: vi.fn(),
    stop,
    page: async () => page,
    getId: () => "sid",
    getResponse: () => ({ viewer_url: "https://viewer.test/" }),
  });
  return { page, location, send, request, context, stop, nodes, childFrames, worlds };
}

it("requires HTTPS, starts a blank unrecorded session and cleans it up once", async () => {
  const f = fixture();
  for (const raw of ["javascript:void(0)", "http://example.test", "https://name@example.test/"])
    await expect(openWeb(raw)).rejects.toThrow(/HTTPS/);
  expect(Session).not.toHaveBeenCalled();
  const web = await openWeb(url);
  expect(Session.mock.calls[0][0]).toMatchObject({
    solve_captchas: false,
    record_session: false,
    log_session: false,
  });
  expect(Object.keys(Session.mock.calls[0][0])).not.toContainEqual(
    expect.stringMatching(/vault|profile|cookie|auth_ids/),
  );
  expect(f.context.clearCookies).toHaveBeenCalledOnce();
  expect(f.send.mock.calls.at(-1)?.[0]).toBe("Fetch.enable");
  expect(web.sessionId).toBe("sid");
  await web.close();
  await web.close();
  await expect(web.look()).rejects.toThrow();
  expect(f.stop).toHaveBeenCalledOnce();
});

it("pins even the initial redirect chain and refuses to keep a failed session", async () => {
  const f = fixture();
  f.page.goto.mockImplementationOnce(async () => {
    await f.request(url);
    await f.request(foreign, "Document", "GET", { redirectedRequestId: "initial" });
    return { ok: () => true };
  });
  await expect(openWeb(url)).rejects.toThrow(/approved site/);
  expect(f.send.mock.calls.at(-1)?.[0]).toBe("Fetch.failRequest");
  expect(f.stop).toHaveBeenCalledOnce();
});

it("enforces the document policy and only permits static Google assets off-origin", async () => {
  const f = fixture();
  const web = await openWeb(url);
  await f.request(url, "Document", "GET", { responseStatusCode: 200, responseHeaders: [] });
  expect(f.send).toHaveBeenCalledWith(
    "Fetch.continueResponse",
    expect.objectContaining({
      responseHeaders: [
        expect.objectContaining({ value: expect.stringContaining("form-action 'self'") }),
      ],
    }),
  );
  const asset = "https://www.gstatic.com/app.js";
  await f.request(asset, "Script");
  expect(f.send.mock.calls.at(-1)?.[0]).toBe("Fetch.continueRequest");
  for (const target of [
    foreign,
    asset,
    "http://docs.google.com/",
    "https://docs.google.com:8443/",
  ]) {
    await f.request(target, "Fetch", "POST");
    expect(f.send.mock.calls.at(-1)?.[0]).toBe("Fetch.failRequest");
  }
  f.location.href = foreign;
  await expect(web.look()).rejects.toThrow(/safely/);
  expect(f.page.evaluateHandle).not.toHaveBeenCalled();
  expect(f.stop).toHaveBeenCalledOnce();
});

it("keeps forms distinct, hides values and binds actions to the exact visible field", async () => {
  const first = new Item("form", { action: "/callback" }, "Request a call");
  const second = new Item("form", {}, "Subscribe");
  const input = new Item("textarea", {}, secret);
  input.labels = [new Item("label", {}, "Your question")];
  input.value = secret;
  input.form = first;
  const button = new Item("input", { type: "submit", value: "Send request" });
  button.form = first;
  const newsletter = new Item("input", { placeholder: "Newsletter" });
  newsletter.form = second;
  const link = new Item("a", { href: "/help" }, "Help");
  const f = fixture(input, button, newsletter, link);
  f.location.search = "?value=" + secret;
  const web = await openWeb(url);
  const view = await web.look();
  expect(JSON.stringify(view)).not.toContain(secret);
  const [field, send, other, help] = view.controls;
  expect(field).toMatchObject({ label: "Your question", filled: true, formText: "Request a call" });
  expect(send).toMatchObject({
    formId: field.formId,
    label: "Send request",
    actionOrigin: new URL(url).origin,
  });
  expect(send.formText).toBeUndefined();
  expect(other.formId).not.toBe(field.formId);
  expect(help.href).toBe("https://docs.google.com/help");
  const literal = 'A "quoted" value; doNothing()';
  await web.act({ op: "fill", ref: field.ref, value: literal });
  expect(input.fill).toHaveBeenCalledWith(literal);
  expect(f.page.evaluateHandle.mock.calls[0][0]).not.toContain(literal);
  await expect(web.act({ op: "click", ref: send.ref })).rejects.toThrow(/again/);
  expect(button.click).not.toHaveBeenCalled();
});

it("excludes hidden, credential, file, payment and unsafe destination controls", async () => {
  const input = (attrs: Record<string, string>) =>
    new Item("input", { placeholder: "Test", ...attrs });
  const hidden = input({});
  hidden.hidden = true;
  const disabled = input({});
  disabled.disabled = true;
  const foreignForm = input({});
  foreignForm.form = new Item("form", { action: foreign });
  fixture(
    hidden,
    disabled,
    foreignForm,
    input({ type: "password" }),
    input({ type: "file" }),
    input({ autocomplete: "cc-number" }),
    input({ name: "card_cvv" }),
    input({ placeholder: "One-time code" }),
    input({ name: "password" }),
    input({ type: "submit", formaction: foreign }),
    new Item("a", { href: "/news", target: "_blank" }, "New tab"),
    ...[
      foreign,
      "javascript:void(0)",
      "mailto:test@example.test",
      "data:,text",
      "https://name@docs.google.com",
      "//other.test",
      "/items?action=delete",
    ].map((href) => new Item("a", { href }, "More")),
  );
  const web = await openWeb(url);
  expect((await web.look()).controls).toEqual([]);
});

it("leaves hidden form helpers untouched and refuses visible login forms", async () => {
  const form = new Item("form", { method: "post" }, "Callback");
  const helper = new Item("input", { autocomplete: "new-password", placeholder: "Private" });
  helper.form = form;
  helper.hidden = true;
  form.options = [helper];
  const name = new Item("input", { placeholder: "Name" });
  name.form = form;
  fixture(name, helper);
  const web = await openWeb(url);
  expect((await web.look()).controls.map((c) => c.label)).toEqual(["Name"]);
  helper.hidden = false;
  helper.rect.right = -9999;
  expect((await web.look()).controls.map((c) => c.label)).toEqual(["Name"]);
  helper.rect.right = 100;
  expect((await web.look()).controls).toEqual([]);
});

it("rejects old refs, changed form actions, replaced nodes and incorrect operations", async () => {
  const button = new Item("button", { type: "submit" }, "Submit");
  const f = fixture(button);
  const web = await openWeb(url);
  const first = (await web.look()).controls[0];
  const next = (await web.look()).controls[0];
  expect(next.ref).not.toBe(first.ref);
  await expect(web.act({ op: "click", ref: first.ref })).rejects.toThrow();
  const ref = async () => (await web.look()).controls[0].ref;
  await expect(web.act({ op: "fill", ref: await ref(), value: "x" })).rejects.toThrow();
  const before = await ref();
  button.attrs.formaction = foreign;
  await expect(web.act({ op: "click", ref: before })).rejects.toThrow();
  delete button.attrs.formaction;
  const old = await ref();
  f.nodes[0] = new Item("button", { type: "submit" }, "Submit");
  await expect(web.act({ op: "click", ref: old })).rejects.toThrow();
  expect(button.click).not.toHaveBeenCalled();
  expect(f.nodes[0].click).not.toHaveBeenCalled();
});

it("uses the Google Forms heading, radio group and scoped listbox choices", async () => {
  const group = new Item("div", {}, "Choose a day *");
  const days = ["Monday", "Tuesday"].map((day) => {
    const radio = new Item("div", { role: "radio", "aria-label": day });
    radio.group = group;
    return radio;
  });
  group.options = days;
  const menu = new Item("div", { role: "listbox", "aria-label": "Time" });
  menu.options = ["Morning", "Afternoon"].map(
    (label) => new Item("div", { role: "option" }, label),
  );
  const native = new Item("select", { "aria-label": "Location" });
  native.options = [new Item("option", {}, "Office")];
  fixture(...days, menu, native);
  const web = await openWeb(url);
  const [day] = (await web.look()).controls;
  expect(day).toMatchObject({ label: "Choose a day * — Monday", required: true });
  await web.act({ op: "click", ref: day.ref });
  expect(days[0].click).toHaveBeenCalledOnce();
  days[0].attrs["aria-checked"] = "true";
  const [chosen, other, dropdown] = (await web.look()).controls;
  expect(chosen.checked).toBe(true);
  expect(other.required).toBe(false);
  expect(dropdown.options).toEqual(["Morning", "Afternoon"]);
  await web.act({ op: "select", ref: dropdown.ref, value: "Afternoon" });
  expect(menu.options[1].click).toHaveBeenCalledOnce();
  const pick = (await web.look()).controls[3];
  await web.act({ op: "select", ref: pick.ref, value: "Office" });
  expect(native.selectOption).toHaveBeenCalledWith({ label: "Office" });
});

it("blocks callback submission when only the SMS checkbox legend marks consent required", async () => {
  const form = new Item("form", { method: "post" }, "Request a call");
  const sms = new Item("input", { type: "checkbox" });
  sms.form = form;
  sms.group = new Item("div", { role: "listitem" });
  sms.fieldset = new Item("fieldset");
  const legend = new Item("legend", {}, "SMS opt-in (Required)");
  sms.fieldset.legend = legend;
  sms.labels = [new Item("label", {}, "Send me text messages")];
  const button = new Item("input", { type: "submit", value: "REQUEST APPOINTMENT" });
  button.form = form;
  const clinic = "https://office.example.org/callback/";
  fixture(sms, button).location.href = clinic;
  const web = await openWeb(clinic);
  const view = await web.look();
  const [consent, submit] = view.controls;
  expect(consent).toMatchObject({
    type: "checkbox",
    required: true,
    checked: false,
    filled: false,
    label: "SMS opt-in (Required) — Send me text messages",
  });
  for (const { ref } of [consent, submit])
    expect(guardWebAction(view, { op: "click", ref }, "book")).toBe("blocked");
  expect(sms.click).not.toHaveBeenCalled();
  expect(button.click).not.toHaveBeenCalled();
  for (const marker of ["(Optional)", "(Not required)"]) {
    legend.textContent = "SMS opt-in " + marker;
    const next = await web.look();
    expect(next.controls[0].required).toBe(false);
    expect(next.controls[0].checked).toBe(false);
  }
  await web.close();
});

it("prioritizes forms over navigation and keeps long form context on only one field", async () => {
  const menu = Array.from(
    { length: 110 },
    (_, i) => new Item("a", { href: "/nav/" + i }, "Menu " + i),
  );
  const form = new Item("form", {}, "Free appointment. ".repeat(400));
  const field = new Item("input", { placeholder: "First name" });
  const button = new Item("button", { type: "submit" }, "Request appointment");
  field.form = button.form = form;
  fixture(...menu, field, button);
  const view = await (await openWeb(url)).look();
  expect(view.controls).toHaveLength(100);
  expect(view.controls[0].formText?.length).toBeGreaterThan(5000);
  expect(view.controls[1].type).toBe("submit");
  expect(view.controls[1].formText).toBeUndefined();
});

it("distinguishes an optional save prompt from disabled Google Forms behind sign-in", async () => {
  const prompt = new Item("div", {}, "Sign in to Google to save your progress.");
  const field = new Item("input", { placeholder: "Name" });
  const send = new Item("div", { role: "button" }, "Submit");
  fixture(prompt, field, send);
  const web = await openWeb(url);
  const available = await web.look();
  expect(available.controls).toHaveLength(2);
  expect(available.text).not.toMatch(/Sign-in required/);
  field.disabled = true;
  send.attrs["aria-disabled"] = "true";
  const gated = await web.look();
  expect(gated.text).toMatch(/^Sign-in required/);
  expect(gated.controls).toEqual([]);
});

function gravity() {
  const name = "gform_ajax_frame_3";
  const action = new URL("/callback", url).href;
  const frame = new Item("iframe", { name, src: "about:blank" });
  frame.hidden = true;
  const form = new Item(
    "form",
    { id: "gform_3", target: name, action: action + "#gf_3", method: "post" },
    "Call me",
  );
  const send = new Item("input", { type: "submit", value: "Request appointment" });
  send.form = form;
  const f = fixture(frame, send);
  const child = { name, id: "reply", url: "about:blank" };
  f.childFrames.push({ frame: child });
  const post = async (dest = action, frameId = "reply", method = "POST", extra = {}) => {
    await f.request(dest, "Document", method, { frameId, ...extra });
    return f.send.mock.calls.at(-1)?.[0];
  };
  return { f, action, frame, form, send, child, post };
}

// The isolated worlds expose only a single form and its enclosing validation
// summary. Marker state is independent of the main page's visible inventory.
function validationDocument(id = "3") {
  const state = {
    summary: "",
    label: "Email",
    type: "email",
    error: "",
    invalid: false,
    missing: false,
  };
  const wrapper = {
    classList: { contains: (name: string) => name === "gfield_error" && !!state.error },
    querySelector: (selector: string) => {
      if (selector.includes(".gform_validation_errors") && state.summary)
        return { textContent: state.summary };
      if (selector.includes(".gfield_validation_message") && state.error)
        return { textContent: state.error };
      return null;
    },
  };
  const form = {
    ...wrapper,
    id: "gform_" + id,
    getAttribute: (key: string) => key === "target" ? "gform_ajax_frame_" + id : null,
    querySelectorAll: () => [{
      type: state.type,
      value: secret,
      labels: [{ textContent: state.label }],
      closest: (s: string) => s === ".gfield" ? wrapper : null,
      getAttribute: (key: string) => key === "aria-invalid" && state.error ? "true" : null,
      matches: (s: string) => s === ":user-invalid" && state.invalid,
      willValidate: true,
      validity: { valid: !state.invalid, valueMissing: state.missing },
    }],
  };
  return {
    state,
    getElementById: (key: string) =>
      key === "gform_" + id ? form : key === "gform_wrapper_" + id ? wrapper : null,
  };
}

async function replyForm(destination?: string, formNumber?: string) {
  const { f, action, send, post, child } = gravity();
  const main = validationDocument();
  const reply = validationDocument(formNumber);
  f.worlds.set(100, main);
  f.worlds.set(200, reply);
  const web = await openWeb(url);
  const before = await web.look();
  send.click.mockImplementation(async () => {
    await post();
    await post(action, "reply", "POST", { responseStatusCode: 200 });
    child.url = destination ?? action + "#gf_3";
  });
  const submit = async () => {
    await web.act({ op: "click", ref: before.controls[0].ref });
    return web.look();
  };
  return { before, submit, main: main.state, reply: reply.state, send, web, child, post, action };
}

it.each([
  ["name", "text", "Full Name"],
  ["email", "email", "Email Address"],
  ["phone", "tel", "Phone Number"],
  ["comments", "textarea", "Comments"],
  ["sms", "checkbox", "SMS opt-in"],
])("reports a scoped %s error after an authorized Gravity Forms reply with a fragment", async (field, type, label) => {
  const { before, submit, reply, web } = await replyForm();
  expect(before.validation).toBeUndefined();
  Object.assign(reply, { label, type, error: "Invalid entry " + secret });
  const after = await submit();
  expect(after.validation).toEqual({ fields: [field], reason: "invalid" });
  expect(JSON.stringify(after)).not.toContain('"validation"');
  expect(JSON.stringify([after, after.validation])).not.toContain(secret);
  await web.close();
});

it.each([
  ["This field is required.", "", "required", ["email"]],
  ["", "There was a problem with your submission.", "rejected", []],
  ["", "reCAPTCHA verification failed", "verification", []],
] as const)("classifies scoped markers without exposing raw messages (%s, %s)", async (error, summary, reason, fields) => {
  const { submit, reply, web } = await replyForm();
  Object.assign(reply, { error, summary });
  expect((await submit()).validation).toEqual({ reason, fields });
  await web.close();
});

it.each([true, false])("recognizes fresh native errors without a POST (missing %s)", async (missing) => {
  const { send, submit, main, web } = await replyForm();
  send.click.mockImplementation(async () => {
    Object.assign(main, { invalid: true, missing });
  });
  expect((await submit()).validation).toEqual({
    fields: ["email"],
    reason: missing ? "required" : "invalid",
  });
  await web.close();
});

it("ignores an existing main form error and a frame without a matching POST response", async () => {
  const { send, submit, main, reply, child, web } = await replyForm();
  main.error = "This field is required.";
  reply.summary = "reCAPTCHA verification failed";
  send.click.mockImplementation(async () => {
    child.url = new URL("/callback", url).href;
  });
  expect((await submit()).validation).toBeUndefined();
  await web.close();
});

it("ignores an unacknowledged POST even if the frame URL and error markers match", async () => {
  const { send, submit, reply, post, action, child, web } = await replyForm();
  reply.error = "This field is required.";
  send.click.mockImplementation(async () => {
    await post();
    child.url = action;
  });
  expect((await submit()).validation).toBeUndefined();
  await web.close();
});

it("requires a new document in the same authorized response frame", async () => {
  const { submit, reply, child, web } = await replyForm();
  Object.assign(child, { loaderId: "original-document" });
  reply.error = "This field is required.";
  expect((await submit()).validation).toBeUndefined();
  Object.assign(child, { loaderId: "new-document", id: "other-frame" });
  expect((await web.look()).validation).toBeUndefined();
  await web.close();
});

it("never sends unknown labels or error content to the host result or the planner", async () => {
  const { submit, reply, web } = await replyForm();
  reply.label = "Unexpected " + secret;
  reply.error = "Invalid entry " + secret;
  const result = await submit();
  expect(result.validation).toEqual({ reason: "rejected", fields: [] });
  expect({ ...result }).not.toHaveProperty("validation");
  expect(JSON.stringify([result, result.validation])).not.toContain(secret);
  await web.close();
});

it("never interprets an unmarked native constraint on a re-rendered frame as a rejection", async () => {
  const { submit, reply, web } = await replyForm();
  reply.invalid = reply.missing = true;
  expect((await submit()).validation).toBeUndefined();
  await web.close();
});

it.each([
  [foreign, "3"],
  [new URL("/other", url).href, "3"],
  [undefined, "4"],
] as const)("ignores a different response URL or form ID (%s, %s)", async (dest, id) => {
  const { submit, reply, web } = await replyForm(dest, id);
  reply.error = "This field is required.";
  expect((await submit()).validation).toBeUndefined();
  await web.close();
});

it("permits just one authorized same-origin Gravity Forms POST into its own hidden frame", async () => {
  const { action, frame, form, send, post } = gravity();
  const web = await openWeb(url);
  const view = await web.look();
  expect(view.controls[0].label).toBe("Request appointment");
  expect(await post()).toBe("Fetch.failRequest");
  const sequence: (string | undefined)[] = [];
  send.click.mockImplementation(async () => {
    sequence.push(await post(foreign));
    sequence.push(await post(action + "?extra"));
    sequence.push(await post(action, "wrong-frame"));
    sequence.push(await post(action, "reply", "GET"));
    sequence.push(await post());
    sequence.push(await post());
    sequence.push(await post(action, "reply", "POST", { responseStatusCode: 200 }));
  });
  await web.act({ op: "click", ref: view.controls[0].ref });
  expect(sequence).toEqual([
    "Fetch.failRequest",
    "Fetch.failRequest",
    "Fetch.failRequest",
    "Fetch.failRequest",
    "Fetch.continueRequest",
    "Fetch.failRequest",
    "Fetch.continueResponse",
  ]);
  expect(await post()).toBe("Fetch.failRequest");
  frame.hidden = false;
  expect((await web.look()).controls).toEqual([]);
  frame.rect.width = frame.rect.height = 0;
  expect((await web.look()).controls[0].label).toBe("Request appointment");
  frame.hidden = true;
  frame.attrs.src = foreign;
  expect((await web.look()).controls).toEqual([]);
  frame.attrs.src = "about:blank";
  form.attrs.target = "_blank";
  expect((await web.look()).controls).toEqual([]);
});
