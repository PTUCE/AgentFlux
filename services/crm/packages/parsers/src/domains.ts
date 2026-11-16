// Only domains explicitly owned by the operator can identify team mail.
// A forms-only domain must not turn system notifications into sales messages.
function domains(variable: string, fixture: string) {
  const raw = process.env.NODE_ENV === "test" ? fixture : (process.env[variable] ?? "");
  const values = raw.toLowerCase().split(",").map((d) => d.trim()).filter(Boolean);
  for (const domain of values) {
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
      throw new Error("Invalid domain in " + variable);
    }
  }
  return values;
}

const team = domains("CRM_TEAM_DOMAINS", "team.example.test");
const forms = domains("CRM_FORM_DOMAINS", "forms.example.test");
export const OWN_AUTH_DOMAINS = [...new Set([...team, ...forms])];

function matches(address: string, list: string[]) {
  const parts = address.trim().toLowerCase().split("@");
  return parts.length === 2 && !!parts[0] && list.includes(parts[1]!);
}

export const isOutgoing = (address: string) => matches(address, team);
export const isWebsite = (address: string) => matches(address, forms) && !isOutgoing(address);
export const isFormSender = (address: string) =>
  matches(address, forms) || (/^info@/i.test(address.trim()) && isOutgoing(address));
