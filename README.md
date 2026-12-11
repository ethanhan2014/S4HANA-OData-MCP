# S/4HANA OData MCP

A reusable SAP CAP application written in TypeScript. It lets desktop AI apps (Joule Work Desktop, Claude Desktop, and other MCP clients that support OAuth) discover and read any standard or custom OData V2/V4 service exposed by S/4HANA, with the signed-in user's own SAP authorizations.

Administrators register services on a configuration page (`/whitelist`), either by picking from the backend's Gateway catalog or by typing a service path. Entries are stored in the BTP **Destination service**, not in code or a database, so adding a service needs no code change, redeploy or restart. No customer endpoints, credentials or business models are included.

## MCP tools

All tools are read-only (`GET` only; no `$batch`, functions, actions or writes).

| Tool | Purpose |
| --- | --- |
| `list_services` | Discovery step 1: registered services with their admin-written description and tags. |
| `list_entity_sets` | Discovery step 2: entity sets of a service, with labels and key fields. |
| `describe_entity_set` | Discovery step 3: keys, properties (type, label, filterable, sortable), navigation properties, page limit and date-literal syntax. |
| `read_data` | Reads a collection (`select`, `filter`, `search`, `order_by`, `skip`, `page_size`, `include_count`, one-level `expand`) or a single record by `key`. Follows `next_link` for paging. |
| `health_check` | Registry storage, registered and skipped entries, SAP systems and limits. It does not call SAP. |

Discovery data is cached in memory, with no time-based expiry:

- **Service list** (step 1) is cached until a service is added, edited or removed on the configuration page, or an administrator clicks **Clear cache**.
- **Metadata** (steps 2–3, also used by `read_data` to check fields and convert dates) is cached per service until that service's entry is edited or removed, **Refresh metadata** is clicked for it, or **Clear cache** is clicked. A failed metadata load is not cached.
- **Business data** returned by `read_data` is never cached. Every read goes to SAP with the caller's identity.

A service's metadata is fetched once and shared by all users. Caches are per app instance and start empty after a restart.

### Dates and times (V2)

OData V2 sends `Edm.DateTime` / `Edm.DateTimeOffset` as `/Date(1700000000000)/` and `Edm.Time` as `PT10H30M00S`. For V2 services, `read_data` keeps the raw field and adds a `readable_<field>` value next to it, including inside expanded rows:

```json
{ "CreationDate": "/Date(1700000000000)/", "readable_CreationDate": "2023-11-14T22:13:20Z",
  "CreationTime": "PT10H30M00S", "readable_CreationTime": "10:30:00" }
```

Conversion is driven by the property type in metadata, so text fields that happen to look like dates are never touched. V2 ticks are UTC milliseconds, so any `+0060`-style offset suffix doesn't shift the result. V4 values are already ISO 8601 and are returned unchanged. The OData version comes from the service's registry entry. `$filter` text is passed to SAP unchanged; `describe_entity_set` returns the correct date-literal syntax for the version (for example `datetime'2024-01-31T00:00:00'` for V2).

### Limits and paging

| Setting | Default | Notes |
| --- | --- | --- |
| `MAX_PAGE_SIZE` | `1000` | Server-wide rows per call. A service entry may set a lower `maxPageSize`, never a higher one. |
| `MAX_RESPONSE_BYTES` | `20971520` (20 MiB) | Applies to data and metadata. Over-limit responses return an error suggesting `select` or a smaller `page_size`. |

The server never fetches more pages automatically. Pass `next_link` back with only `service_id` and `entity_set`. SAP Gateway often builds continuation links from an internal host name, so only the link's path and query are trusted. The path must be exactly the registered service and entity set, and the link is rebuilt on the destination URL. `$top` is re-capped. Only one-level `$expand` is allowed.

When SAP rejects a query with HTTP 4xx (other than 401/403), its OData error message is returned to the agent so it can fix the query. URLs are stripped and the message is truncated to 1,000 characters.

## Configuration model (Destination service)

Two kinds of subaccount destinations drive the server:

**SAP systems.** Any destination with the additional property `mcp.backend=true`. It appears in the configuration page's system list immediately. Supported authentication:

| `ProxyType` / `Authentication` | Use |
| --- | --- |
| `OnPremise` + `PrincipalPropagation` | S/4HANA on-premise or private cloud through Cloud Connector |
| `Internet` + `OAuth2SAMLBearerAssertion` or `OAuth2JWTBearer` | S/4HANA Cloud, with the user propagated |
| `BasicAuthentication` | Only with `mcp.allowSharedCredentials=true`. This is for sandbox or demo systems; every caller shares one SAP user. |

The URL must be the system root (`https://host:port`, no path). Add `sap-client` as usual.

**Registered services.** The configuration page writes one destination per service, named `MCP_SVC_<ID>`, using the bound Destination service instance's REST API. It has a placeholder URL and these properties:

| Property | Meaning |
| --- | --- |
| `mcp.kind` | `service` |
| `mcp.name` | Display name |
| `mcp.backend` | Name of the SAP system destination |
| `mcp.servicePath` | For example `/sap/opu/odata/sap/API_SALES_ORDER_SRV` |
| `mcp.odataVersion` | `v2` or `v4` |
| `mcp.description` | Text agents read to choose the service |
| `mcp.tags` | Comma-separated |
| `mcp.maxPageSize` | Optional, lowers `MAX_PAGE_SIZE` |

Entries can also be edited in the BTP cockpit. Cockpit edits take effect after **Clear cache** on the configuration page or an app restart. Edits made on the page take effect immediately. An invalid entry, or one whose system is missing, is skipped and listed in `health_check` instead of disabling the other services. Because state lives in the Destination service, the app survives restage and can run more than one instance. A subaccount allows up to 1,000 destinations.

## Configuration page

`/whitelist` (Administrator role) lets you:
- **Browse catalog:** pick a system and version to list the services activated in Gateway (`/IWFND/CATALOGSERVICE;v=2` for V2, the `iwfnd/config` service groups for V4). The call uses your own identity through principal propagation. **Use** pre-fills the form.
- **Add / Edit:** set the ID, name, system, version, path, **description for AI agents**, tags and an optional max page size.
- **Refresh metadata:** drop and reload one service's cached metadata after a backend change.
- **Clear cache:** drop the cached service list and all cached metadata; both reload on next use. Use it after editing destinations in the BTP cockpit.
- **Remove.**

Write a good description: it's what an agent uses to choose a service.

## Desktop MCP client sign-in

The backend has its own small OAuth authorization server in front of the app's XSUAA instance (`src/oauth.ts`, ported from `delivery-pulse-jwd-mcp`). It provides:
- discovery at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`;
- dynamic client registration (`/oauth/register`) with signed, stateless client IDs, so it survives restarts;
- PKCE (S256);
- authorize and token proxying to XSUAA, signing in through the IdP set by `SAP_IDP` (default `sap.default`).

The XSUAA JWT stays on the server. Clients get sealed access tokens (up to 1 hour) and refresh tokens, with a fixed 72-hour session. `/mcp` accepts only these sealed tokens. Raw XSUAA bearer tokens, client-credentials and technical users are rejected, so every SAP call is made as a real signed-in user.

To connect Joule Work Desktop or Claude Desktop:

| Setting | Value |
| --- | --- |
| URL | `https://<backend-route>/mcp` (the CAP app, not the router) |
| Transport | Streamable HTTP |
| Authentication | OAuth 2.0, client ID/secret **automatic** |

Callbacks must be loopback (`http://localhost:<port>/…` or `http://127.0.0.1:<port>/…`). For a client with a fixed HTTPS callback, add it to `OAUTH_REDIRECT_ALLOWLIST` (comma-separated, exact URIs) **and** to XSUAA `redirect-uris`. Assign role collections to users under the `SAP_IDP` origin.

## Audit

Every tool call writes one structured `[audit]` log line: tool, user, status, duration, service, entity set and query options (each value truncated to 512 characters). No row data is logged. The lines go to Cloud Foundry logs, or SAP Cloud Logging if it is bound.

## Local development

Use Node.js 22.12+ or 24.

```sh
git clone https://github.com/ethanhan2014/S4HANA-OData-MCP.git
cd S4HANA-OData-MCP
npm ci
cp .env.example .env
npm run dev
```

Open `http://localhost:4004/whitelist/` and sign in with mocked Basic auth: `admin` / `admin` manages services, and `reader` / `reader` can call MCP. Without a Destination binding the registry is kept **in memory**, with placeholder systems from `DEV_BACKENDS`. Real SAP reads need a user XSUAA JWT, so use the `hybrid` profile with `cds bind` to the Destination, Connectivity and XSUAA instances.

`npm test` compiles and runs unit and end-to-end MCP tests with fake SAP responses. `npm run build` creates the production build.

## Cloud Foundry deployment

Entitlements: Cloud Foundry runtime, XSUAA `application`, Destination `lite`, Connectivity `lite`. No HANA or other database.

1. Rename apps, resources and role collections in `mta.yaml` and `xs-security.json` if you install several copies.
2. Check the module properties `SAP_IDP`, `MAX_PAGE_SIZE`, `MAX_RESPONSE_BYTES` and optionally `OAUTH_REDIRECT_ALLOWLIST`.
3. Build and deploy:

```sh
mbt build
cf deploy mta_archives/odata-mcp-template_2.0.0.mtar
```

4. Create the SAP system destinations with `mcp.backend=true`; see the table above.
5. For on-premise systems, configure Cloud Connector: the service paths, the Gateway catalog paths if you want the picker, principal propagation and user mapping.
6. Assign `OData MCP Administrator` or `OData MCP Reader`.
7. Open `https://<router-route>/whitelist/`, add services, then connect a desktop client to `https://<backend-route>/mcp`.

The identity chain is: desktop client → OAuth bridge → XSUAA (`SAP_IDP`) user JWT → CAP JWT validation and role check → SAP Cloud SDK destination resolution with that JWT → Connectivity / Cloud Connector (or SAML/JWT bearer for cloud) → SAP backend user.

`/health` is unauthenticated process liveness for Cloud Foundry. Neither it nor `health_check` proves backend connectivity.

## Source references

- [CAP custom servers and middleware](https://cap.cloud.sap/docs/node.js/cds-server)
- [CAP authentication](https://cap.cloud.sap/docs/node.js/authentication)
- [SAP Cloud SDK destinations](https://sap.github.io/cloud-sdk/docs/js/features/connectivity/destinations)
- [SAP Cloud SDK principal propagation](https://sap.github.io/cloud-sdk/docs/js/features/connectivity/principal-propagation)
- [Destination service REST API](https://help.sap.com/docs/connectivity/sap-btp-connectivity-cf/destination-service-rest-api)
- [MCP Streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
