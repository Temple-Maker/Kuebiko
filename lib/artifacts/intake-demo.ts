import { parseIntakeAnswers } from "./intake-answers";

// A self-contained fictional household for the December 2026 demonstration.
// All details beyond the two names are invented for this example. Do not
// read profiles, calendars, emails or earlier answers to build the sample.
const example = `County: Marin
Applicant: Maya Bell
Middle name: Isabel
Other legal names: None
DOB: 06/12/2007
Age: 19
Gender at birth: Female
Pronouns: she/her
Address: 101 Example Way, San Rafael, CA 94901
Legal address: Same as physical address
Mailing address: Same as physical address
Unhoused: No
Phone: (415) 555-0142
Email: maya.bell@example.org
Birthplace: San Rafael, CA
Language: Spanish
Interpreter needed: Yes
Prior regional center: No prior application or regional center services.
Parent: Alex Bell
Parent address: Same as applicant
Parent phone: (415) 555-0143
Parent email: alex.bell@example.org
Parent language: English and Spanish
Referrer: Jordan Lee
Referrer address: 4 Demo Ln, San Rafael, CA 94901
Referrer phone: (415) 555-0144
Referrer email: j.lee@example.org
Referrer language: English
Submitter: Parent of unconserved adult
Area of concern: Autism
Other concerns: Maya needs help communicating in busy places and adapting to schedule changes.
Lives with: Maya lives with her parent, Alex Bell, in San Rafael.
Daily supports: A picture schedule, reminders to prepare meals and practice taking the bus.
Support providers: Alex helps at home. Jordan Lee, her transition teacher, helps with travel and work.
Special education: Yes
Education category: Autism and speech or language impairment
Classroom: Inclusion with aides
Credential: Certificate of completion
Worked: Yes
Employer: Willow School library, supported work program
Job duties: Sorted returned books, scanned barcodes and restocked shelves with a job coach.
DOR: Yes
DOR details: San Rafael office, Casey Rivera, vocational rehabilitation counselor
Mental health diagnoses: Yes
Mental health details: Generalized anxiety disorder
Behaviors: When it gets noisy, Maya may leave the group to find a quiet space.`;

export function demoIntakeFields(): Record<string, string> {
  const fields = parseIntakeAnswers(example);
  if (!fields) throw new Error("Invalid fictional intake fixture.");
  return fields;
}
