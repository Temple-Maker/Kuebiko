export type VisitSlot = { id: string; label: string; start: string };
export type CareRequest = {
  kind: "book" | "intake" | "records";
  child: string;
  parent: string;
  email: string;
  detail: string;
  slot?: VisitSlot;
};
export type CareReceipt = {
  ref: string;
  at: string;
  kind: CareRequest["kind"];
  slot?: VisitSlot;
};

export type CareDialog = {
  id: string;
  at: string;
  photonRequestIds?: string[];
  stage: "task" | "which" | "details" | "slot";
  kind?: CareRequest["kind"];
  slots?: VisitSlot[];
  offset?: number;
};
export const booking = "book-appointment";
export const form = "submit-form";
export const isCare = (id: string) => id === booking || id === form;
