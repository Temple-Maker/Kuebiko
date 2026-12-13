import { beforeEach, expect, it, vi } from "vitest";
import { register } from "../instrumentation";
import { stopReminderTimer } from "../lib/personal/timer";

type Deliver = (body: string, id: string) => Promise<boolean>;
const mocks = vi.hoisted(() => ({
  photon: { mock: false },
  dispatch: vi.fn<(deliver: Deliver) => Promise<number>>(),
  nudges: vi.fn<(deliver: Deliver) => Promise<number>>(),
  send: vi.fn<(body: string, id: string) => Promise<void>>(),
  read: vi.fn<() => { messages: Record<string, unknown>[] }>(),
  network: vi.fn<typeof fetch>(),
}));
vi.mock("../lib/config", () => ({ config: { photon: mocks.photon } }));
vi.mock("../lib/store", () => ({ read: mocks.read }));
vi.mock("../lib/personal/tasks", () => ({
  dispatchDueReminders: mocks.dispatch,
}));
vi.mock("../lib/personal/proactive", () => ({
  dispatchDueNudges: mocks.nudges,
}));
vi.mock("../lib/adapters/photon", () => ({ sendPhoton: mocks.send }));

const tick = 10_000;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NEXT_PHASE", "phase-production-server");
  vi.stubEnv("NEXT_PRIVATE_BUILD_WORKER", undefined);
  vi.stubEnv("KUEBIKO_REMINDERS", "1");
  vi.stubGlobal(
    "fetch",
    mocks.network.mockReset().mockRejectedValue(Error("offline")),
  );
  mocks.photon.mock = false;
  mocks.read.mockReset().mockReturnValue({ messages: [] });
  mocks.send.mockReset().mockResolvedValue(undefined);
  mocks.dispatch.mockReset().mockResolvedValue(0);
  mocks.nudges.mockReset().mockResolvedValue(0);
  return () => {
    stopReminderTimer();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    expect(mocks.network).not.toHaveBeenCalled();
  };
});

it.each([
  ["NEXT_RUNTIME", "edge"],
  ["NEXT_RUNTIME", undefined],
  ["NEXT_PHASE", "phase-production-build"],
  ["NEXT_PRIVATE_BUILD_WORKER", "1"],
  ["KUEBIKO_REMINDERS", undefined],
  ["KUEBIKO_REMINDERS", "0"],
  ["KUEBIKO_REMINDERS", "true"],
])("skips polling with %s=%s", async (name, value) => {
  vi.stubEnv(name!, value);
  await register();
  expect(vi.getTimerCount()).toBe(0);
  expect(mocks.dispatch).not.toHaveBeenCalled();
  expect(mocks.nudges).not.toHaveBeenCalled();
});

it("skips polling with a mocked phone", async () => {
  mocks.photon.mock = true;
  await register();
  expect(vi.getTimerCount()).toBe(0);
  expect(mocks.dispatch).not.toHaveBeenCalled();
  expect(mocks.nudges).not.toHaveBeenCalled();
});

it("keeps one unref'ed timer and skips busy ticks across reloads", async () => {
  const intervals = vi.spyOn(globalThis, "setInterval");
  let finish!: (count: number) => void;
  mocks.dispatch.mockReturnValueOnce(
    new Promise<number>((resolve) => {
      finish = resolve;
    }),
  );
  await register();
  await register();
  expect(intervals).toHaveBeenCalledTimes(1);
  expect(intervals.mock.results[0].value.hasRef()).toBe(false);
  await vi.advanceTimersByTimeAsync(tick - 1);
  expect(mocks.dispatch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.dispatch).toHaveBeenCalledTimes(1);

  vi.resetModules();
  await (await import("../instrumentation")).register();
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(2 * tick);
  expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  expect(mocks.nudges).not.toHaveBeenCalled();
  finish(0);
  await vi.advanceTimersByTimeAsync(tick);
  expect(mocks.dispatch).toHaveBeenCalledTimes(2);
  stopReminderTimer();
  expect(vi.getTimerCount()).toBe(0);
});

it("resumes on the following tick after dispatch rejects", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.dispatch.mockRejectedValueOnce(Error("private-sample"));
  mocks.nudges.mockRejectedValueOnce(Error("private-sample"));
  await register();
  await vi.advanceTimersByTimeAsync(2 * tick);
  expect(mocks.dispatch).toHaveBeenCalledTimes(2);
  expect(mocks.nudges).toHaveBeenCalledTimes(2);
  expect(mocks.nudges.mock.calls[0][0]).toBe(mocks.dispatch.mock.calls[0][0]);
  expect(mocks.dispatch.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.nudges.mock.invocationCallOrder[0],
  );
  expect(String([...warn.mock.calls, ...error.mock.calls])).not.toContain(
    "private-sample",
  );
});

it("stops at the next tick if reminders have been disabled", async () => {
  await register();
  vi.stubEnv("KUEBIKO_REMINDERS", "0");
  await vi.advanceTimersByTimeAsync(tick);
  expect(mocks.dispatch).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

const ack = {
  id: "reminder_test",
  channel: "photon",
  direction: "out",
  mocked: false,
  providerId: "provider-test",
};

it.each([
  { name: "confirmed", messages: [ack], expected: true },
  { name: "missing", messages: [], expected: false },
  { name: "duplicate", messages: [ack, ack], expected: false },
  { name: "failed", messages: [{ ...ack, failed: true }], expected: false },
  { name: "mocked", messages: [{ ...ack, mocked: true }], expected: false },
  { name: "other ID", messages: [{ ...ack, id: "other" }], expected: false },
  { name: "email", messages: [{ ...ack, channel: "email" }], expected: false },
  { name: "inbound", messages: [{ ...ack, direction: "in" }], expected: false },
  {
    name: "blank ID",
    messages: [{ ...ack, providerId: "  " }],
    expected: false,
  },
  {
    name: "no provider ID",
    messages: [{ ...ack, providerId: undefined }],
    expected: false,
  },
])(
  "checks the stored acknowledgment after sending ($name)",
  async ({ messages, expected }) => {
    let result: boolean | undefined;
    mocks.dispatch.mockImplementationOnce(async (deliver) => {
      result = await deliver("Call home", ack.id);
      return Number(result);
    });
    mocks.send.mockImplementationOnce(async () => {
      await Promise.resolve();
      mocks.read.mockReturnValue({ messages });
    });
    await register();
    await vi.advanceTimersByTimeAsync(tick);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith("Call home", ack.id);
    expect(result).toBe(expected);
  },
);
