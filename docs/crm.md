# AgentFlux CRM

Open **CRM** in the AgentFlux sidebar to manage enquiries, customers, meetings, offers, follow-ups and payments. The CRM interface is in German. Drag cards between ten stages, search the customer directory, keep notes and review changes in the timeline. The board updates across signed-in devices.

The CRM is optional and runs alongside AgentFlux. It has separate accounts, a PostgreSQL database and encryption keys. Agents and workflows do not automatically receive customer records. Manual use needs no AI provider or external account.

## Start from source

Use the current source checkout, not the prebuilt 0.3.0 release. From the repository root, run:

```sh
docker compose -f compose.yaml -f compose.crm.yaml up -d --build --wait
```

The CRM shares the AgentFlux address under `/crm/`. By default use [localhost:4310](http://localhost:4310/#crm) consistently, including for invitations: the passkey is tied to this host. The CRM and database have no published ports. PostgreSQL uses a shared Unix socket with networking disabled.

## Register the first administrator

1. Replace the example name and email below and run the command in the same folder. It prints a single-use invitation valid for 24 hours. No email is sent.

   ```sh
   docker compose -f compose.yaml -f compose.crm.yaml exec crm node --experimental-transform-types src/cli.ts invite:bootstrap --name "Alex Demo" --email alex@example.org
   ```

2. Open the printed link in your usual browser. Choose **Passkey einrichten** and use a device-bound passkey, such as Windows Hello. Superadmins require a device-bound credential. The page displays a device code.
3. Replace the code in the following command with the one on your screen:

   ```sh
   docker compose -f compose.yaml -f compose.crm.yaml exec crm node --experimental-transform-types src/cli.ts device:approve XXXX-XXXX-XXXX-XXXX
   ```

4. In the same browser profile, open [AgentFlux → CRM](http://localhost:4310/#crm). Enter your email and select **Mit Passkey anmelden**. Choose **Neue Anfrage** for a new board card, or **Kunden → Neuer Kunde** for a contact. Invite colleagues via **Konten**.

Use both Compose files when starting, updating or stopping this installation. Back up the `crm-db` and `crm-keys` volumes together. The database alone cannot restore encrypted fields. Keep keys out of the source checkout. A normal `docker compose -f compose.yaml -f compose.crm.yaml down` preserves the volumes.

## Optional connections

**Einstellungen** holds IMAP, SMTP, Calendly, Bexio and Zoom settings. The background scheduler is off by default. Configure the relevant domains before importing mail. Add these variables to the root `.env` as needed and rerun the startup command:

| Variable | Purpose |
| --- | --- |
| `CRM_TEAM_DOMAINS` | Comma-separated mail domains your team controls. Identifies outgoing messages and excludes team addresses from customers. Leave shared public mail domains out. |
| `CRM_FORM_DOMAINS` | Comma-separated domains used for website forms. A dedicated forms domain treats non-form messages as system mail. Include a team domain here too if it sends forms. |
| `CRM_SYNC_LIVE` | Set to `1` to schedule enabled sources, follow-up rules and self-checks. Reminders also require enabled SMTP and explicit reminder settings. |
| `CRM_ORIGIN` | Exact public browser origin without a trailing slash, default `http://localhost:4310`. For a custom host configure HTTPS, proxy streaming and AgentFlux's host allowlist as well. |

The **Regeln** page describes automatic movements. The defaults target German-language service and coaching enquiries, Swiss time and dates, and an initial mail import starting no earlier than January 2026. Review form labels, mail authentication headers, meeting names and reminder text before enabling sync. Use the callback URL shown under **Einstellungen** for Bexio.

The CRM login protects the CRM only. Keep the AgentFlux host local or separately access-controlled. Optional host monitoring and reverse-proxy access logs require their own event sources and are not enabled by this Compose setup.

## Development

With Node 24 and pnpm installed, run these commands from the repository root:

```sh
pnpm --dir services/crm install --frozen-lockfile
pnpm --dir services/crm typecheck
pnpm --dir services/crm test
pnpm --dir services/crm build
```

The browser smoke test needs Microsoft Edge and a **fresh, disposable** Compose project. It creates a test administrator, approves a virtual authenticator and writes synthetic records. With the default port free:

```sh
docker compose -p afcrm-review -f compose.yaml -f compose.crm.yaml up -d --build --wait
node services/crm/e2e/smoke.mjs afcrm-review-crm-1 artifacts/crm-e2e
docker compose -p afcrm-review -f compose.yaml -f compose.crm.yaml down -v
```
