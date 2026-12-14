import { expect, it } from "vitest";
import { testerTarget } from "@/lib/adapters/tester-route";

// testerTarget receives a parsed event after the raw webhook has been verified.
// Both E.164 numbers are reserved for fictional use.
const now = Date.parse("2026-12-13T22:00:00Z");
const tester = { handle: "+12025550123", line: "+12025550124", since: now - 120_000 };
const projectId = "fixture-project";
const target = { personId: "fixture-person", senderId: "fixture-agent", spaceId: "fixture-space" };
const origin = { projectId, platform: "imessage" };
const iso = (ms: number) => new Date(ms).toISOString();

function event() {
  return {
    type: "message.received",
    data: {
      projectId,
      object: {
        ...origin,
        id: "fixture-incoming",
        createdAt: iso(now - 500),
        status: "received",
        deletedAt: null,
        sentBy: { ...origin, id: target.personId, kind: "human", handle: tester.handle },
        receivedBy: { ...origin, id: target.senderId, kind: "agent", handle: tester.line },
        space: {
          ...origin, id: target.spaceId, kind: "direct",
          participantIds: [target.personId, target.senderId],
        },
        content: { type: "text", format: "plain", text: "Hello" },
      },
    },
  };
}
type Message = ReturnType<typeof event>["data"]["object"];
const route = (input: unknown, policy = tester) =>
  testerTarget(input, projectId, policy, now);

it("extracts only the verified direct pair's IDs, in either participant order", () => {
  const e = event();
  expect(route(e)).toEqual(target);
  e.data.object.space.participantIds.reverse();
  Reflect.deleteProperty(e.data.object, "deletedAt");
  expect(route(e)).toEqual(target);
  Object.assign(e.data.object, { content: { type: "attachment", attachmentId: "fixture-file" } });
  expect(route(e)).toEqual(target);
});

it("rejects malformed envelopes, other projects and message updates", () => {
  for (const invalid of [null, {}, { data: {} }, { type: "message.received", data: { projectId } }])
    expect(route(invalid)).toBeUndefined();
  const e = event();
  expect(route({ ...e, type: "message.updated" })).toBeUndefined();
  expect(route({ ...e, data: { ...e.data, projectId: "different-project" } })).toBeUndefined();
});

const invalid: [string, (m: Message) => void][] = [
  ["missing message ID", m => { Reflect.deleteProperty(m, "id"); }],
  ["empty human ID", m => { m.sentBy.id = ""; }],
  ["empty agent ID", m => { m.receivedBy.id = ""; }],
  ["empty space ID", m => { m.space.id = ""; }],
  ["outbound message status", m => { m.status = "delivered"; }],
  ["deleted message", m => { Object.assign(m, { deletedAt: iso(now) }); }],
  ["agent posing as human", m => { m.sentBy.kind = "agent"; }],
  ["human as recipient", m => { m.receivedBy.kind = "human"; }],
  ["other sender", m => { m.sentBy.handle = "+12025550125"; }],
  ["other assigned line", m => { m.receivedBy.handle = "+12025550126"; }],
  ["missing sender handle", m => { Reflect.deleteProperty(m.sentBy, "handle"); }],
  ["missing receiving line", m => { Reflect.deleteProperty(m, "receivedBy"); }],
  ["group space", m => { m.space.kind = "group"; }],
  ["missing participants", m => { Reflect.deleteProperty(m.space, "participantIds"); }],
  ["one participant", m => { m.space.participantIds.pop(); }],
  ["extra participant", m => { m.space.participantIds.push("third"); }],
  ["duplicate participants", m => { m.space.participantIds[1] = target.personId; }],
  ["different participant", m => { m.space.participantIds[0] = "other"; }],
  ["one ID on both ends", m => {
    m.receivedBy.id = m.sentBy.id;
    m.space.participantIds = [m.sentBy.id, m.sentBy.id];
  }],
  ["invalid timestamp", m => { m.createdAt = "not-a-time"; }],
  ["before the tester was enabled", m => { m.createdAt = iso(tester.since - 1); }],
  ["too far in the future", m => { m.createdAt = iso(now + 30_001); }],
];
it.each(invalid)("rejects %s", (_, change) => {
  const e = event();
  change(e.data.object);
  expect(route(e)).toBeUndefined();
});

it.each(["message", "sentBy", "receivedBy", "space"] as const)(
  "rejects conflicting project and platform metadata on %s",
  part => {
    const e = event();
    const m = e.data.object;
    const snapshot = part === "message" ? m : m[part];
    snapshot.projectId = "other-project";
    expect(route(e)).toBeUndefined();
    snapshot.projectId = projectId;
    snapshot.platform = "sms";
    expect(route(e)).toBeUndefined();
  },
);

it.each(["2025550123", "12025550123", "+1202555012", "+120255501230", "+44205550123", "+1 202 555 0123"])(
  "requires US E.164 on both sides even when the configured handle matches %s",
  number => {
    const sender = event();
    sender.data.object.sentBy.handle = number;
    expect(route(sender, { ...tester, handle: number })).toBeUndefined();
    const receiver = event();
    receiver.data.object.receivedBy.handle = number;
    expect(route(receiver, { ...tester, line: number })).toBeUndefined();
  },
);

it("enforces the rolling replay window independently of the activation cutoff", () => {
  const e = event();
  const earlier = { ...tester, since: now - 3_600_000 };
  e.data.object.createdAt = iso(now - 300_001);
  expect(route(e, earlier)).toBeUndefined();
  e.data.object.createdAt = iso(now - 300_000);
  expect(route(e, earlier)).toEqual(target);
  e.data.object.createdAt = iso(tester.since);
  expect(route(e)).toEqual(target);
  e.data.object.createdAt = iso(now + 30_000);
  expect(route(e)).toEqual(target);
});

it("rejects a configuration with identical human and agent handles", () => {
  const e = event();
  e.data.object.receivedBy.handle = tester.handle;
  expect(route(e, { ...tester, line: tester.handle })).toBeUndefined();
});
