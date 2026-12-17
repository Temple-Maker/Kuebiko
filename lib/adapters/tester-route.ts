import { request } from "node:http";
import { z } from "zod";
import { config } from "../config";
import { read } from "../store";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,180}$/);
const number = z.string().regex(/^\+1[2-9]\d{9}$/);
const identity = z.object({
  id,
  projectId: id,
  platform: z.literal("imessage"),
});
const received = z.object({
  type: z.literal("message.received"),
  data: z.object({
    projectId: id,
    object: identity.extend({
      createdAt: z.iso.datetime({ offset: true }),
      status: z.literal("received"),
      deletedAt: z.null().optional(),
      sentBy: identity.extend({ kind: z.literal("human"), handle: number }),
      receivedBy: identity.extend({ kind: z.literal("agent"), handle: number }),
      space: identity.extend({
        kind: z.literal("direct"),
        participantIds: z.tuple([id, id]),
      }),
    }),
  }),
});

export type Tester = { handle: string; line: string; since: number };

// Only call after verifying the original signed body. This checks the
// envelope and participants, not permission to access a household.
export function directImessage(event: unknown, projectId: string, now: number) {
  const data = received.safeParse(event).data?.data;
  if (!data || data.projectId !== projectId) return;
  const m = data.object,
    { sentBy: person, receivedBy: agent, space } = m;
  const at = Date.parse(m.createdAt);
  if (
    !(now - 300_000 <= at && at <= now + 30_000) ||
    ![m, person, agent, space].every((x) => x.projectId === projectId) ||
    person.handle === agent.handle ||
    person.id === agent.id ||
    !space.participantIds.includes(person.id) ||
    !space.participantIds.includes(agent.id)
  )
    return;
  return m;
}

// Run after signature validation in BOTH processes. A new tester is bound
// to the two handles in one assignment, not just any user of a shared line.
export function testerTarget(
  event: unknown,
  projectId: string,
  tester: Tester,
  now: number,
) {
  const m = directImessage(event, projectId, now);
  if (
    !m ||
    !(
      tester.since > 0 &&
      tester.since <= now &&
      tester.since <= Date.parse(m.createdAt)
    ) ||
    m.sentBy.handle !== tester.handle ||
    m.receivedBy.handle !== tester.line
  )
    return;
  return {
    personId: m.sentBy.id,
    senderId: m.receivedBy.id,
    spaceId: m.space.id,
  };
}

export function configuredTester() {
  const handle = process.env.FLORENCE_TEST_HANDLE,
    line = process.env.FLORENCE_TEST_LINE;
  const since = Number(process.env.FLORENCE_TEST_SINCE);
  const socket = process.env.FLORENCE_TEST_SOCKET;
  if (!handle || !line || !since || !socket?.startsWith("/")) return;
  return { handle, line, since, socket };
}

// The owner server only relays an authorized test conversation. No owner
// headers, cookies, token, messages or credentials accompany the event.
export async function forwardTester(
  event: unknown,
  raw: string,
  headers: Headers,
) {
  const test = configuredTester();
  if (!test) return;
  const target = testerTarget(event, config.photon.projectId, test, Date.now());
  if (!target) return;
  const owner = read().photonSpace;
  if (
    !owner?.personId ||
    owner.spaceId === target.spaceId ||
    owner.personId === target.personId
  )
    return new Response(null, { status: 204 });
  const ok = await new Promise<boolean>((done) => {
    const forwarded: Record<string, string> = {
      "content-type": "application/json",
    };
    for (const key of ["webhook-id", "webhook-timestamp", "webhook-signature"])
      forwarded[key] = headers.get(key) ?? "";
    const req = request(
      {
        socketPath: test.socket,
        method: "POST",
        path: "/inbound",
        headers: forwarded,
      },
      (res) => {
        res.resume();
        done(res.statusCode === 204);
      },
    );
    req.on("error", () => done(false));
    req.setTimeout(120000, () => req.destroy());
    req.end(raw);
  });
  return new Response(null, { status: ok ? 204 : 503 });
}
