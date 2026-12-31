# Writing a connector

Connectors live in [src/lib/connector-sdk.ts](../src/lib/connector-sdk.ts). A connector only converts an external system into `IngestedRecord`s. The platform does the rest:

- scheduling, the sync queue, and retries;
- column masking and PII redaction;
- chunking, the keyword index, and embeddings;
- record permissions;
- lake snapshots;
- change detection and soft removal;
- retention;
- the audit log.

## The contract

```ts
registerConnector({
  kind: "zendesk",                 // lowercase id stored on the source
  label: "Zendesk",                // shown in messages
  category: "saas",                // files | database | warehouse | cloud-storage | saas | api
  requiredConfig: ["subdomain", "apiToken"], // checked before read() runs
  optionalConfig: ["query"],
  locatorConfigKey: "subdomain",   // optional: fill this setting from the source locator when empty
  incremental: false,              // true if read() honours ctx.cursor
  permissionAware: false,          // true if records carry allowedPrincipals
  async read({ locator, config, cursor }) {
    const tickets = await fetchTickets(config);  // your code; use AbortSignal.timeout
    return {
      complete: true,              // false = partial or incremental, so unseen records are not removed
      records: tickets.map((ticket) => ({
        sourceLocator: `ticket/${ticket.id}`, // stable id within the source
        title: ticket.subject,
        content: ticket.description,
        fields: [`status: ${ticket.status}`, `priority: ${ticket.priority}`],
        domain: "semi-structured",            // structured | semi-structured | unstructured
        entityKeys: { ticket_id: String(ticket.id) },
        // allowedPrincipals: ["alice@example.com"], // when permissionAware
      })),
    };
  },
});
```

## Rules

- **Settings** arrive decrypted in `config`. They are stored encrypted with `CONNECTOR_CONFIG_KEY`. Never log them.
- **Errors:** throw `ConnectorError(message, retryable)` from `connector-limits.ts`. Ingestion retries `retryable: true` errors with backoff during the same sync. `false` fails at once and marks the source as needing attention. Messages are shown to admins, so do not include secrets.
- **Limits:** respect the record and byte caps in `connector-limits.ts`, and set network timeouts.
- **Incremental syncs:** return `{ complete: false, cursor }`, and read `ctx.cursor` on the next run. A full re-read must return `complete: true` so deleted items are soft-removed.
- **Permissions:** set `allowedPrincipals` (lowercase emails) when the source system has per-item sharing. Viewers and analysts then see only records shared with them.

## Adding a built-in connector

1. Add the definition to the `builtIn` array in `connector-sdk.ts`. Source creation accepts any registered kind.
2. Add the kind to the `ConnectorKind` union in `connector-adapters.ts`, and to `BUILT_IN_KINDS`.
3. Add the settings form in the Sources screen (`src/app/page.tsx`).
4. Add a test using a fake server or mock client. See `tests/connectors.test.ts`.
