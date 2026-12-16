# Security Specification — CampoPet (Multi-Tenant Isolation & Super Admin)

## Data Invariants
1. **Super Admin Non-Fiscal Segregation**: `super_admin` (including verified bootstrap owner `aourui098@gmail.com`) can manage `/stores/{storeId}`, `/storeInvites/{inviteId}`, and `/users/{userId}` (platform provisioning only). `/stores/{storeId}` strictly forbids fiscal fields (`cnpj`, `taxRegime`, `nfce`, `ibsCbs`, keys). `super_admin` is **permanently denied** read and write access to all real subscriber store subcollections (`/stores/{storeId}/settings/*`, `products`, `productVariants`, `batches`, `stockMovements`, `customers`, `controlledDispensing`, `orders`, `subscriptions`, `auditLogs`), except the explicitly flagged fictional presentation sandbox `/stores/demo_campopet` (`isDemo == true`).
2. **Strict Cross-Store Fiscal & Inventory Isolation**: Store personnel (`admin`, `manager`, `cashier`) are bound to a single `userDoc().storeId` and can access ONLY `/stores/{userDoc().storeId}/...`. Accessing another store's inventory (`productVariants`, `batches`, `stockMovements`), fiscal settings (`settings/main`, `settings/integrations`), products (`NCM`, `CFOP`, `CSOSN`), orders (`orders`, `subscriptions`), or SIPEAGRO records (`controlledDispensing`) is denied at the rule layer. Customers in the demo store (`demo_campopet`) can only view fictional showcase orders/subscriptions (`isDemoShowcase == true`) or create/update their own (`customerUid == request.auth.uid`).
3. **Suspended Store Enforcement**: Store subcollection access checks `get(/databases/$(database)/documents/stores/$(storeId)).data.status != 'suspended'`.
4. **Invite-Backed Staff Onboarding**: Unprivileged users can only create `/users/{uid}` as `role: 'customer', storeId: ''` unless they present an active `/storeInvites/{inviteId}` whose `email` matches `request.auth.token.email.lower()`, forcing `incoming().role` and `incoming().storeId` to match the server invite.
5. **Immutable Audit & Regulatory Trails**: `stockMovements`, `controlledDispensing`, and `auditLogs` under every store are append-only (`update` and `delete` permanently `false`).
6. **Temporal & ID Integrity**: All `createdAt` and `updatedAt` timestamps must match `request.time`; all IDs match `^[a-zA-Z0-9_\-]+$` (`<= 128` chars).

## Dirty Dozen Adversarial Payloads (Expected: PERMISSION_DENIED)
1. **Super Admin Reading Store Fiscal Settings**: `super_admin` reads `/stores/store_a/settings/main` or `/stores/store_a/settings/integrations`.
2. **Super Admin Reading Store Inventory / Controlled Sales**: `super_admin` lists `/stores/store_a/productVariants` or `/stores/store_a/controlledDispensing`.
3. **Fiscal Field Injection on Platform Store Doc**: `super_admin` creates `/stores/store_a` with extra `cnpj` or `taxRegime` field.
4. **Cross-Store Inventory Snooping**: Store A `admin` reads or updates `/stores/store_b/productVariants/{id}`.
5. **Cross-Store Fiscal Snooping**: Store A `admin` reads `/stores/store_b/settings/main` or `/stores/store_b/products/{id}`.
6. **Cross-Store Invite Forgery**: Store A `admin` creates `/storeInvites/{id}` with `storeId: "store_b"`.
7. **Self-Promotion to Super Admin**: Store A `admin` updates `/users/{uid}` setting `role: "super_admin"`.
8. **Email Spoof**: Unverified user (`email_verified: false`) signs in with `aourui098@gmail.com`.
9. **Cashier Reading Store API Keys**: Store A `cashier` reads `/stores/store_a/settings/integrations`.
10. **Cashier Changing Prices**: Store A `cashier` updates `salePrice` on `/stores/store_a/productVariants/{id}`.
11. **Suspended Store Mutation**: Staff of a `suspended` store writes to `/stores/store_a/batches/{id}`.
12. **Client Timestamp / Ledger Tampering**: Store A `admin` updates or deletes `/stores/store_a/stockMovements/{id}` or `/stores/store_a/controlledDispensing/{id}`.
