// The planner chooses the service. These are the only terms that can leave
// the app, regardless of what the planner writes in a tool argument.
// A symptom, diagnosis or assistant suggestion cannot supply a specialty.
export const services = {
  "physical therapy":
    /\b(?:physical therap(?:y|ists?)|physiotherap(?:y|ists?)|PT)\b/i,
  "mental health counseling":
    /\b(?:mental (?:health )?(?:therap(?:y|ists?)|care|counsel(?:ing|ors?))|mental health|psychotherap(?:y|ists?)|counsel(?:ing|ors?)|talk therapy|psychologists?)\b/i,
  "primary care":
    /\b(?:primary care|family (?:medicine|doctors?|physicians?)|general practitioners?|PCP)\b/i,
  pediatrics: /\bpediatric(?:s|ians?)\b/i,
  "dental care": /\b(?:dentists?|dentistry|dental)\b/i,
  "eye care": /\b(?:optometr(?:y|ists?)|eye (?:care|exams?|doctors?))\b/i,
  "occupational therapy": /\boccupational therap(?:y|ists?)\b/i,
  "speech therapy":
    /\b(?:speech therap(?:y|ists?)|speech[ -]language patholog(?:y|ists?))\b/i,
  dermatology: /\bdermatolog(?:y|ists?)\b/i,
  audiology: /\b(?:audiolog(?:y|ists?)|hearing (?:exams?|tests?))\b/i,
};
export type Service = keyof typeof services;
export function isService(key: string): key is Service {
  return typeof key === "string" && Object.hasOwn(services, key);
}
