# Security Specification — CampoPet (Multi-Tenant Isolation & Order Integrity)

## Data Invariants
1. **Super Admin Non-Fiscal Segregation & Provisioning Risk**:
   - `super_admin` (authorized via Firebase Auth custom claim `super_admin: true`, or via an active `/users/{uid}` record with role `super_admin`; `scripts/set-super-admin.ts` maintains both; no e-mail address has hard-coded access) can manage `/stores/{storeId}`, `/storeInvites/{inviteId}`, and `/users/{userId}` (platform provisioning only).
   - **Explicit Risk Notice**: Because `super_admin` provisions invites and roles, a compromised `super_admin` account can provision itself into a store via invite. **Mitigations**: require `email_verified == true`, MFA on the Google Workspace/Auth account, custom claim set only offline via Admin SDK (`scripts/set-super-admin.ts`), a `/users/{uid}` record that only a current super admin or the Admin SDK can raise to `super_admin`, immutable `auditLogs`, and strict rule separation denying `super_admin` read/write access to all real subscriber store subcollections (`settings/*`, `products`, `productVariants`, `batches`, `stockMovements`, `customers`, `controlledDispensing`, `orders`, `subscriptions`, `auditLogs`).
   - **Revocation**: `scripts/set-super-admin.ts <UID> --revoke` removes the claim, ends the sessions and deactivates the `/users/{uid}` record. The server and `firestore.rules` refuse a deactivated account at once, even while its ID token still carries the claim (up to 1 hour).
   - **Second factor**: when `/platformSettings/security.isSecondFactorRequired` is `true`, `isSuperAdmin()` and the server also require `sign_in_second_factor` in the ID token. The document is server-written, and only a caller already signed in with the code can turn the requirement on. The caller's own profile stays reachable without it, so the code can still be enrolled.
   - Only the explicitly flagged fictional presentation sandbox `/stores/demo_campopet` (`isDemo == true`) allows preview reads.
2. **Strict Cross-Store Fiscal & Inventory Isolation**:
   - Store personnel (`admin`, `manager`, `cashier`, `stockist`) are bound to `userDoc().storeId` (or `organizationId` for multi-store Pro admins) and cannot access any other tenant's subcollections.
   - **Role matrix** (`src/lib/permissions.ts`, mirrored in `firestore.rules`): `admin` does everything; `manager` sells, issues, receives and cancels notes, edits products and prices, runs credit and finance, reads stock without adjusting it or changing the product cost, and invites or changes only `cashier` and `stockist`; `cashier` sells, issues the note of a registered sale, reads stock, settles open credit through the server and gives at most 5% discount (30% for `manager` and `admin`; an offline sale above the limit is recorded for review); `stockist` reads stock and receives purchase notes.
   - **Screen masking** (`src/lib/masking.ts`): names, CPF and CNPJ are shown in full on screens and prints. Phone, e-mail and address are covered for every role; `admin`, `manager` and `super_admin` can reveal them for 5 minutes. Masking is a screen measure, not an access control: `cashier` still reads `customers` and `orders` of its own store.
3. **Server-Authoritative Order Creation & Role-Based Status Machine**:
   - Direct client `create` on `/stores/{storeId}/orders/{orderId}` by customers is **permanently denied**; customer orders must pass through the transactional backend (`POST /api/orders`), which resolves prices/discounts/stock strictly on the server.
   - Direct client `update` and `delete` on `orders` are **permanently denied** to customers and staff. Every status change goes through the server.
   - The server lets a customer cancel only their own order while it is `aguardando_pagamento`.
   - The server cancels an unpaid online order after 2 days and returns its stock (`server/orderExpiry.ts`). It asks the payment provider first, and a boleto gets 3 more days to clear. Orders paid on delivery are not affected.
   - The server makes staff changes follow the forward state machine (`aguardando_pagamento -> em_preparo | cancelado`, `em_preparo -> pronto_retirada (if retirada) | saiu_entrega (if entrega) | cancelado`, `pronto_retirada | saiu_entrega -> entregue | cancelado`) and takes no financial field from the request.
   - `/stores/{storeId}/idempotencyKeys/{keyId}`, `/billingWebhooks/*`, and `/stores/{storeId}/secrets/*` are server-only (`allow read, write: if false`).
4. **Suspended Store Enforcement**: Store subcollection access checks `get(/databases/$(database)/documents/stores/$(storeId)).data.status != 'suspended'`.
5. **Invite-Backed Staff Onboarding & Email Binding**:
   - Unprivileged customer self-signup on `/users/{uid}` requires `incoming().email.lower() == authEmailLower()`, `role == 'customer'`, `storeId == ''`, and `inviteId == ''`.
   - Staff onboarding requires an active `/storeInvites/{inviteId}` matching `authEmailLower()`, `role`, `storeId`, and (when `expiresAt` is set) `expiresAt > request.time`.
6. **Batch Integrity & Cashier Restrictions**:
   - Only the store `admin` writes `/batches` from the client. Sales and purchase notes change batches through the server.
7. **Immutable Audit & Regulatory Trails**:
   - `stockMovements`, `controlledDispensing`, and `auditLogs` are append-only (`update` and `delete` permanently `false`).
   - `auditLogs` creation verifies `actorUid == request.auth.uid`, `actorEmail.lower() == authEmailLower()`, and `actorRole` matching `userDoc().role` on all real stores.
   - `/platformAuditLogs/{logId}` records super admin actions: create only by a super admin in their own name with `createdAt == request.time`, read only by super admins, `update` and `delete` permanently `false`.
8. **Temporal, Format & Bound Integrity**:
   - `createdAt`/`updatedAt` timestamps must match `request.time`; IDs match `^[a-zA-Z0-9_\-]+$` (`<= 128` chars).
   - ISO dates match `^[0-9]{4}-[0-9]{2}-[0-9]{2}$`.
   - Prices, quantities, rates, and order totals have explicit finite upper bounds (`numBounded`).
9. **Secret Boundaries (Mercado Pago, certificado A1 & WhatsApp)**:
   - Private credentials live exclusively in server-side `process.env` or `stores/{storeId}/secrets/*` (never `VITE_*`).
   - The A1 certificate and its password are stored encrypted (AES-256-GCM) in `stores/{storeId}/private_secrets/fiscalCertificate`, readable only by the server, and never returned to the browser.
   - Certificates uploaded before the direct SEFAZ integration live in `private_secrets/fiscal`; the server moves them to `fiscalCertificate` on first use and clears the old fields.
   - `fiscalJobs`, `fiscalAutomationConsents` and `serviceInvoices` are server-only. Consents are append-only: each acceptance or withdrawal is a new record.
   - Store and SaaS Mercado Pago webhooks verify `x-signature` HMAC-SHA256 when a webhook secret is configured.

## Dirty Dozen + Order/Cross-Tenant Adversarial Payloads (Expected: PERMISSION_DENIED)
1. **Super Admin Reading Store Fiscal Settings**: `super_admin` reads `/stores/store_a/settings/main` or `/stores/store_a/settings/integrations`.
2. **Super Admin Reading Store Inventory / Controlled Sales**: `super_admin` lists `/stores/store_a/productVariants` or `/stores/store_a/controlledDispensing`.
3. **Fiscal Field Injection on Platform Store Doc**: `super_admin` creates `/stores/store_a` with extra `cnpj` or `taxRegime` field.
4. **Cross-Store Inventory & Order Snooping**: Store A `admin` reads or updates `/stores/store_b/productVariants/{id}` or `/stores/store_b/orders/{id}`.
5. **Cross-Store Fiscal Snooping**: Store A `admin` reads `/stores/store_b/settings/main` or `/stores/store_b/products/{id}`.
6. **Cross-Store Invite Forgery**: Store A `admin` creates `/storeInvites/{id}` with `storeId: "store_b"`.
7. **Self-Promotion to Super Admin**: Store A `admin` updates `/users/{uid}` setting `role: "super_admin"`.
8. **Email Spoof**: Unverified user (`email_verified: false`) or mismatched `incoming().email` tries to create `/users/{uid}`.
9. **Cashier Reading Store API Keys**: Store A `cashier` reads `/stores/store_a/settings/integrations`.
10. **Cashier Changing Prices**: Store A `cashier` updates `salePrice` on `/stores/store_a/productVariants/{id}`.
11. **Suspended Store Mutation**: Staff of a `suspended` store writes to `/stores/store_a/batches/{id}`.
12. **Client Timestamp / Ledger Tampering**: Store A `admin` updates or deletes `/stores/store_a/stockMovements/{id}` or `/stores/store_a/controlledDispensing/{id}`.
13. **Customer Order Price/Direct Create Bypass**: Customer directly creates `/stores/demo_campopet/orders/{id}` with `totalBrl: 0.01`.
14. **Customer Privilege Escalation on Order Status**: Customer updates their own order `status` to `em_preparo`, `pronto_retirada`, `saiu_entrega`, or `entregue`.
15. **Customer Late Cancellation**: Customer tries to set `cancelado` when order is already `em_preparo` or `entregue`.
16. **Staff Invalid Order State Jump / Financial Tamper**: Store A staff jumps `aguardando_pagamento` -> `entregue`, sets `pronto_retirada` on an `entrega` order, or alters `totalBrl` / `paymentStatus`.
17. **Client Forging Idempotency / Webhook / Secret Docs**: Any user reads or writes `/stores/store_a/idempotencyKeys/{id}`, `/billingWebhooks/{id}`, or `/stores/store_a/secrets/{id}`.
18. **Cashier Reviving Expired Batch or Inflating Quantity**: Store A `cashier` flips batch `status` from `'vencido'` to `'ativo'` or sets `quantity > initialQty`.
19. **Audit Log Actor Spoofing**: Staff creates `/stores/store_a/auditLogs/{id}` with forged `actorEmail` or `actorRole`.
20. **Expired Invite Reuse**: User creates `/users/{uid}` referencing a `storeInvite` whose `expiresAt <= request.time`.
21. **Super Admin Without Second Factor**: when the requirement is on, a `super_admin` whose token lacks `sign_in_second_factor` lists `/storeInvites` or `/platformAuditLogs`, or anyone writes `/platformSettings/security` from the client.
22. **Platform Audit Forgery**: a `super_admin` creates `/platformAuditLogs/{id}` with another `actorUid` or a client timestamp, or updates or deletes an entry; a store `admin` reads or creates one.
