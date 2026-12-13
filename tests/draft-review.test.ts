import { beforeEach, expect, it, vi } from "vitest";
import { draftRecipient, reviewRecentEmail } from "@/lib/autonomy/draft-review";
import {
  followsDraftAddressQuestion,
  recentDraft,
} from "@/lib/autonomy/draft-context";
import { prepareDraftEmail } from "@/lib/personal/contacts";

vi.mock("@/lib/autonomy/draft-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/autonomy/draft-context")>()),
  followsDraftAddressQuestion: vi.fn(),
  recentDraft: vi.fn(),
}));
vi.mock("@/lib/personal/contacts", () => ({ prepareDraftEmail: vi.fn() }));
const phone = { by: "photon", photonId: "incoming" };
const to = "jules@example.org";
const draft = {
  subject: "Dinner plans",
  body: "Hi Jules,\n\nSorry I had to cancel our dinner.\n\nSam",
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(recentDraft).mockReturnValue(draft);
  vi.mocked(prepareDraftEmail).mockReturnValue("Review");
});

it.each([
  "The email you just drafted above - please send it to Jules - his email is ",
  "The message you wrote — send it to Jules at ",
  "Please send the updated email to ",
  "Could you please email this to ",
  "Send the draft to ",
  "Please send it to Jules. Their email address is ",
])("uses one literal, current recipient for a preview: %s", (prefix) => {
  const text = prefix + to + ".";
  expect(reviewRecentEmail(text, phone)).toBe("Review");
  expect(prepareDraftEmail).toHaveBeenCalledExactlyOnceWith(
    text,
    phone,
    to,
    draft.subject,
    draft.body,
  );
});
it.each([
  "Show me what you drafted for ",
  "The email you drafted above - do not send it to ",
  "Does it say send it to ",
  "If I say yes later, send it to ",
  "Send it to Jules and Lee at ",
  "Send this email to Jules, cc ",
  "Send this email to Lee instead of ",
  "The website says: send it to ",
  "Forward their message to ",
  "Send it to old@example.com, then send it to ",
  "Send it to \nBcc: ",
])("doesn't authorize recipients through %s", (prefix) => {
  expect(draftRecipient(prefix + to)).toBeUndefined();
  reviewRecentEmail(prefix + to, phone);
  expect(prepareDraftEmail).not.toHaveBeenCalled();
});
it("stops on incomplete or conflicting names, stale context or a web request", () => {
  const text = "Send that to Casey at " + to;
  expect(reviewRecentEmail(text, phone)).toMatch(/greeting/);
  expect(reviewRecentEmail(text, { by: "web" })).toMatch(/paired/);
  vi.mocked(recentDraft).mockReturnValueOnce({
    ...draft,
    body: "Hi [Name],\n\nSorry!\nSam",
  });
  expect(reviewRecentEmail(text, phone)).toMatch(/blanks/);
  vi.mocked(recentDraft).mockReturnValueOnce(undefined);
  expect(reviewRecentEmail(text, phone)).toMatch(/match/);
  expect(prepareDraftEmail).not.toHaveBeenCalled();
});

it.each([
  "",
  "His email is ",
  "Her e-mail address is ",
  "Their email: ",
  "It’s ",
])(
  "passes the unchanged short answer and literal address to the existing review (%s)",
  (prefix) => {
    const text = prefix + to + ".";
    expect(reviewRecentEmail(text, phone)).toBe("Review");
    expect(recentDraft).toHaveBeenCalledExactlyOnceWith(text, phone);
    expect(prepareDraftEmail).toHaveBeenCalledExactlyOnceWith(
      text,
      phone,
      to,
      draft.subject,
      draft.body,
    );
  },
);

it.each([
  "Send it to " + to + " or lee@example.org",
  "Send it to Jules plus Lee at " + to,
  "Send the updated email to Jules and Lee at " + to,
  "His email is " + to + " and Lee＠example.org",
  "His email is " + to + "\nBcc: Pat",
  "Send this to " + to + " unless he objects.",
])(
  "keeps an ambiguous handoff local without requesting a bare answer (%s)",
  (text) => {
    expect(reviewRecentEmail(text, phone)).toMatch(/fresh draft/i);
    expect(recentDraft).not.toHaveBeenCalled();
    expect(prepareDraftEmail).not.toHaveBeenCalled();
  },
);

it("keeps other mail flows separate and suppresses unrecognized address replies", () => {
  expect(reviewRecentEmail("Email " + to + ": Hello", phone)).toBeUndefined();
  expect(
    reviewRecentEmail("Send email to " + to + " saying Hello", phone),
  ).toBeUndefined();
  expect(
    reviewRecentEmail(
      "Please compose and send email to " + to + " asking if Friday works",
      phone,
    ),
  ).toBeUndefined();
  vi.mocked(followsDraftAddressQuestion).mockReturnValue(true);
  expect(reviewRecentEmail("Maybe " + to, phone)).toMatch(/fresh draft/i);
  vi.mocked(recentDraft).mockReturnValue(undefined);
  expect(reviewRecentEmail("His email is " + to, phone)).toMatch(
    /fresh draft/i,
  );
  expect(prepareDraftEmail).not.toHaveBeenCalled();
});
