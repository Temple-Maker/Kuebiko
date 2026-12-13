// Only the portal, vault provisioning and the offline Chrome adapter import these.
export const demo = {
  email: "parent@maya.example",
  password: "speech-demo",
  card_number: "4242424242424242",
  card_holder_name: "Alex Bell",
  card_expiration: "12/30",
  card_cvv: "123",
};
export type VaultField = keyof typeof demo;
