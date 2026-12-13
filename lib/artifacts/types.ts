/** A private, single-page document. No markup, remote assets or recipients. */
export type ArtifactDoc = {
  kind: "onepager" | "brief";
  title: string;
  summary: string;
  sections: { heading: string; items: string[] }[];
};
