import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import Home from "@/app/page";

// Supply the same initial snapshot as a successful state poll. Static
// rendering runs neither the polling effect nor any external requests.
vi.mock(import("react"), async (original) => {
  const react = await original();
  return { ...react, useState: vi.fn(react.useState) };
});

function chat(text: string, fields: Record<string, unknown> = {}) {
  const state = {
    runs: [],
    limits: { single: 100, daily: 200, spent: 0 },
    messages: [
      { id: "m", direction: "out", channel: "console", text, ...fields },
    ],
  };
  vi.mocked(useState).mockReturnValueOnce([state, vi.fn()]);
  return renderToStaticMarkup(createElement(Home));
}

const answer = "Web research · Try the lake trail.";
const map = "https://www.parks.example.org/trails/map";
const hours = "https://parks.example.org/hours?day=Sat&utm_source=archive";

it("displays short domain labels while preserving distinct approved destinations", () => {
  const html = chat([answer, map, hours, map].join("\n"), {
    researchLinks: [map, hours],
    researchSources: [map],
  });
  expect(html).toContain("Try the lake trail.");
  expect(html.match(/class="source-chip"/g)).toHaveLength(2);
  expect(html).toContain(`href="${map}"`);
  expect(html).toContain(`href="${hours.replace("&", "&amp;")}"`);
  expect(html).toContain("parks.example.org · 1");
  expect(html).toContain("parks.example.org · 2");
  expect(html.replace(/href="[^"]+"/g, "")).not.toMatch(
    /Web research|utm_source|trails\/map/,
  );
});

it("keeps split source parts accessible, but never turns incoming or unapproved text into links", () => {
  const fields = { channel: "photon", researchLinks: [hours] };
  expect(chat(answer)).not.toContain("Web research");
  const split = chat(hours, fields);
  expect(split).toContain('aria-label="parks.example.org, opens in a new tab"');
  expect(split).toContain('rel="noopener noreferrer"');
  expect(chat(hours, { ...fields, direction: "in" })).not.toMatch(
    /href="https?:/,
  );
  expect(chat([answer, map, hours].join("\n"), fields)).not.toMatch(
    /href="https?:|utm_source/,
  );
  expect(chat(answer + " See " + hours, fields)).not.toMatch(
    /href="https?:|utm_source/,
  );
});

it("retains public calendars when ordinary citations fail screening", () => {
  const a = "https://cal.com/cedar/visit";
  const b = "https://cal.com/juniper/visit";
  for (const prose of [answer, "Try the lake trail."]) {
    const html = chat([prose, hours, a, b].join("\n"));
    expect(html).toContain(`href="${a}"`);
    expect(html).toContain(`href="${b}"`);
    expect(html).not.toMatch(/Web research|utm_source|source-chip/);
  }
});
