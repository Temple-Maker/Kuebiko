import { beforeEach, expect, it, vi } from "vitest";
import { draftRecipient, reviewRecentEmail } from "@/lib/autonomy/draft-review";
import { recentDraft } from "@/lib/autonomy/draft-context";
import { prepareDraftEmail } from "@/lib/personal/contacts";

vi.mock("@/lib/autonomy/draft-context", () => ({ recentDraft: vi.fn() }));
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
