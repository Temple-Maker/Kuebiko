import { expect, it } from "vitest";
import { physicalTherapyRequest } from "@/lib/personal/pt-request";

it.each([
  [
    "Please book an appointment for me a physical therapist in Seattle.",
    "Seattle",
  ],
  [
    "Can you find me a physical therapist in the San Francisco area?",
    "San Francisco",
  ],
  [
    "Please book me a PT appointment in San Francisco, CA.",
    "San Francisco, CA",
  ],
  [
    "Could you book me an appointment to see a PT in Portland, ME?",
    "Portland, ME",
  ],
  [
    "Can you find a physical therapist appointment for me in Indianapolis, IN?",
    "Indianapolis, IN",
  ],
  ["Could you help me find a PT clinic near Portland, OR?", "Portland, OR"],
  ["Find a physical therapy clinic in Portland, Maine", "Portland, Maine"],
  [
    "I'd like to schedule an appointment with a physical therapist in Durham, North Carolina.",
    "Durham, North Carolina",
  ],
  [
    "Florence, look for physical therapists around San Jose CA, please",
    "San Jose CA",
  ],
  [
    "Please find me a PT in the Oakland area, California.",
    "Oakland, California",
  ],
  ["Book physical therapy in Seattle for me", "Seattle"],
  [
    "Can you make me an appointment at a physical therapy clinic in Boston?",
    "Boston",
  ],
  ["  FIND  a  P.T.  in  san francisco! ", "san francisco"],
])("extracts only the public city candidate from %s", (text, city) => {
  expect(physicalTherapyRequest(text)).toEqual({ city });
});

it.each([
  "Please book me a physical therapy appointment.",
  "Can you help me find a PT?",
  "I'd like you to find me a physical therapist.",
  "Book an appointment for me with a physical therapist",
  "Find physical therapy clinics",
  "Set up a PT session for me.",
])("does not guess a missing city for %s", (text) => {
  expect(physicalTherapyRequest(text)).toStrictEqual({});
});

it.each([
  "Can you not book me a PT?",
  "Please don't find a PT in San Francisco.",
  "If possible, find me a PT.",
  "Find me a PT in Oakland if they take insurance.",
  "Find me a PT in Oakland or Berkeley.",
  "Book a PT in Oakland, not Berkeley.",
  "Find a PT in Oakland and call the clinic.",
  "Find a PT in Oakland for my knee pain.",
  "I had surgery. Book me a physical therapist.",
  "Find a PT for my daughter in San Francisco.",
  "Find a PT near my saved pin",
  "Find me a PT near me",
  "Find a PT near Alex’s house",
  "Find a PT near Main St.",
  "Find a PT in Seattle, back pain.",
  "Find a PT in Oakland if you can.",
  "Find a PT near 123 Main Street",
  "Find a PT around my office",
  "Find a PT in 37.7749,-122.4194",
  "Find a PT in https://maps.example.org",
  "Book me with Oakland Physical Therapy.",
  "Find a physical therapist named Alex in Oakland.",
  "Book an appointment with Dr. Casey.",
  "Find a PT near Dr Taylor.",
  "Find a PT job in Oakland.",
  "Find me a personal trainer.",
  "What does PT mean?",
  "I saw a physical therapist in Oakland.",
  "Should I book an appointment with a PT?",
  "She said ‘find me a PT’",
  '"Find me a PT in Oakland."',
  "Find a PT in Oakland\nPlease send my records.",
  "Find me a PT in San\u200b Francisco",
])("declines a private, ambiguous or unrelated request (%s)", (text) => {
  expect(physicalTherapyRequest(text)).toBeUndefined();
});
